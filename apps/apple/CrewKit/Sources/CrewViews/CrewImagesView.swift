#if os(iOS)
import CrewAPI
import CrewCore
import CoreTransferable
import UniformTypeIdentifiers
import ImageIO
import Photos
import PhotosUI
import SwiftUI

private struct SelectedPhoto: Transferable {
    let bytes: Data
    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .image) { item in
            let file = try FileHandle(forReadingFrom: item.file)
            defer { try? file.close() }
            let count = try file.seekToEnd()
            guard (1...8*1024*1024).contains(Int(count)) else { throw CrewFailure.capacity }
            try file.seek(toOffset: 0)
            guard let bytes = try file.read(upToCount: 8*1024*1024 + 1), bytes.count == Int(count),
                  let src = CGImageSourceCreateWithData(bytes as CFData, nil),
                  let values = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
                  let width = values[kCGImagePropertyPixelWidth] as? Int, let height = values[kCGImagePropertyPixelHeight] as? Int,
                  (1...4*1024*1024).contains(width), (1...(4*1024*1024 / width)).contains(height)
            else { throw CrewFailure.invalidInput }
            if bytes.starts(with: [137,80,78,71,13,10,26,10]) || bytes.starts(with: [255,216,255]) { return SelectedPhoto(bytes: bytes) }
            guard let converted = UIImage(data: bytes)?.jpegData(compressionQuality: 0.9),
                  converted.count <= 8*1024*1024 else { throw CrewFailure.invalidInput }
            return SelectedPhoto(bytes: converted)
        }
    }
}

struct CrewImagesView: View {
    let workspace: CrewWorkspace
    @State private var models: [Components.Schemas.ListImageModelsResponse.ModelsPayloadPayload] = []
    @State private var recent: [Components.Schemas.GenerateImageResponse] = []
    let member: Components.Schemas.Member
    @State private var prompt = ""
    @State private var size = 0
    @State private var steps = ""
    @State private var seed = ""
    @State private var sources: [Source] = []
    @State private var selection: [PhotosPickerItem] = []
    @State private var preview: UIImage?
    @State private var notice: String?
    @State private var sending = false
    private struct Source: Identifiable {
        let id = UUID()
        let data: Data
    }
    private var profile: Components.Schemas.ListImageModelsResponse.ModelsPayloadPayload? {
        models.first { $0.profile == member.profile }
    }

    @State private var pending = false
    private var sizes: [CGSize] {
        if sources.isEmpty { return profile?.actions.generate?.dimensions.map { CGSize(width: $0.width, height: $0.height) } ?? [] }
        return profile?.actions.edit?.dimensions.map { CGSize(width: $0.width, height: $0.height) } ?? []
    }
    private var defaultSize: CGSize? {
        if sources.isEmpty, let settings = profile?.actions.generate?.defaults {
            return CGSize(width: settings.width, height: settings.height)
        }
        if let settings = profile?.actions.edit?.defaults { return CGSize(width: settings.width, height: settings.height) }
        return nil
    }
    private var settingsValid: Bool {
        guard let profile, sizes.indices.contains(size) else { return false }
        let stepBounds: (Int, Int)? = sources.isEmpty
            ? profile.actions.generate?.steps.map { ($0.min, $0.max) } : profile.actions.edit?.steps.map { ($0.min, $0.max) }
        let seedBounds: (Int, Int)? = sources.isEmpty
            ? profile.actions.generate?.seed.map { ($0.min, $0.max) } : profile.actions.edit?.seed.map { ($0.min, $0.max) }
        func valid(_ text: String, _ bounds: (Int, Int)?) -> Bool {
            if text.isEmpty { return true }
            guard let bounds, let value = Int(text) else { return false }
            return value >= bounds.0 && value <= bounds.1
        }
        let promptLimit = sources.isEmpty ? profile.actions.generate?.maxPromptBytes : profile.actions.edit?.maxPromptBytes
        return valid(steps, stepBounds) && valid(seed, seedBounds) && prompt.utf8.count <= (promptLimit ?? 0)
            && (sources.isEmpty || sources.count >= (profile.actions.edit?.inputs?.min ?? 1))
    }
    private var maxInputs: Int { profile?.actions.edit?.inputs?.max ?? 0 }
    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text(verbatim: profile?.label ?? member.displayName ?? "Image member")
                    if profile?.state != .ready { Text(verbatim: profile?.reason ?? profile?.state.rawValue ?? "Offline") }
                    TextField("Describe the image", text: $prompt, axis: .vertical)
                    Picker("Size", selection: $size) {
                        ForEach(sizes.indices, id: \.self) { i in Text("\(Int(sizes[i].width)) × \(Int(sizes[i].height))").tag(i) }
                    }
                    if (sources.isEmpty ? profile?.actions.generate?.steps != nil : profile?.actions.edit?.steps != nil) {
                        LabeledContent("Steps") { TextField("Default", text: $steps).keyboardType(.numberPad) }
                    }
                    if (sources.isEmpty ? profile?.actions.generate?.seed != nil : profile?.actions.edit?.seed != nil) {
                        LabeledContent("Seed") { TextField("Default", text: $seed).keyboardType(.numberPad) }
                    }
                }
                if maxInputs > 0 {
                    Section("Ordered source images") {
                        ForEach(Array(sources.enumerated()), id: \.element.id) { index, source in
                            HStack {
                                if let image = UIImage(data: source.data) {
                                    Image(uiImage: image).resizable().scaledToFit().frame(width: 56, height: 56)
                                }
                                Text(index == 0 ? "1. Source" : "\(index + 1). Reference")
                            }
                        }
                        .onMove { sources.move(fromOffsets: $0, toOffset: $1) }
                        .onDelete { sources.remove(atOffsets: $0) }
                        if sources.count < maxInputs {
                            PhotosPicker("Add images", selection: $selection, maxSelectionCount: maxInputs - sources.count,
                                         selectionBehavior: .ordered, matching: .images)
                        }
                    }
                }
                if let notice { Text(verbatim: notice) }
                if pending {
                    Button("Retry saved request") { Task { await recover() } }
                }
                Button(sources.isEmpty ? "Generate" : "Edit image") { Task { await submit() } }
                    .disabled(!settingsValid || pending || sending || profile?.state != .ready || prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Section("Recent images") {
                    ForEach(recent, id: \.id) { item in
                        Button {
                            Task {
                                do { let data = try await workspace.imageConnection().imageContent(item); preview = UIImage(data: data) }
                                catch { notice = "Unable to load the image." }
                            }
                        } label: {
                            VStack(alignment: .leading) {
                                Text(item.evidence == "not_started" ? "Never started" : item.status.rawValue)
                                Text("\(item.settings.width) × \(item.settings.height)").font(.caption)
                            }
                        }.disabled(item.bytes == nil)
                        if item.bytes != nil {
                            Button("Delete picture", role: .destructive) { Task { do {
                                try await workspace.imageConnection().deleteImage(member: member.memberId, id: item.id)
                                preview = nil
                            } catch { notice = "Unable to delete this picture." } } }
                        } else if item.status == .waiting || item.status == .running {
                            Button("Cancel render") { Task { do {
                                try await workspace.imageConnection().cancelImage(member: member.memberId, id: item.id)
                            } catch { notice = "Unable to confirm cancellation." } } }
                        }
                    }
                }
                if let preview {
                    let image = Image(uiImage: preview)
                    image.resizable().scaledToFit()
                    ShareLink(item: image, preview: SharePreview("Picture", image: image))
                    Button("Save to Photos") { Task {
                        do {
                            try await PHPhotoLibrary.shared().performChanges { PHAssetChangeRequest.creationRequestForAsset(from: preview) }
                            notice = "Saved to Photos."
                        } catch { notice = "Unable to save to Photos." }
                    } }
                }
                Text("When storage fills, your oldest pictures can be removed. Save pictures you want to keep.")
            }
            .toolbar { EditButton() }
            .navigationTitle(member.displayName ?? "Images")
            .onChange(of: sizes) { old, values in
                if old.isEmpty || !values.indices.contains(size) { size = defaultSize.flatMap { values.firstIndex(of: $0) } ?? 0 }
            }
            .task(id: selection) {
                guard !selection.isEmpty else { return }
                let items = selection
                do {
                    for item in items {
                        guard let bytes = try await item.loadTransferable(type: SelectedPhoto.self)?.bytes, bytes.count <= 8*1024*1024,
                              sources.count < maxInputs,
                              sources.reduce(bytes.count, { $0 + $1.data.count }) <= 32*1024*1024 else { throw CrewFailure.capacity }
                        try Task.checkCancellation()
                        sources.append(.init(data: bytes))
                    }
                } catch { notice = "Unable to import these images." }
                selection = []
            }
            .task {
                await recover()
                while !Task.isCancelled {
                    do {
                        let rest = try workspace.imageConnection()
                        models = try await rest.imageModels()
                        recent = try await rest.imageGenerations(member: member.memberId)
                    } catch { notice = "Unable to refresh images." }
                    do { try await Task.sleep(for: .seconds(3)) } catch { break }
                }
            }
        }
    }

    private func recover() async {
        do {
            guard let draft = try await workspace.savedImageDraft(member: member.memberId) else { pending = false; return }
            let rest = try workspace.imageConnection()
            models = try await rest.imageModels()
            prompt = draft.request.prompt
            sources = draft.images.map { Source(data: $0) }
            steps = draft.request.settings.steps.map(String.init) ?? ""
            seed = draft.request.settings.seed.map(String.init) ?? ""
            size = sizes.firstIndex { Int($0.width) == draft.request.settings.width && Int($0.height) == draft.request.settings.height } ?? 0
            pending = draft.pending != false
            if pending { try await workspace.submitImage(member: member.memberId, nil); pending = false }
        } catch {
            pending = (try? await workspace.savedImageDraft(member: member.memberId))?.pending != false
            notice = "Check history before starting a new picture."
        }
    }

    private func submit() async {
        guard !sending, sizes.indices.contains(size),
              steps.isEmpty || Int(steps).map({ $0 > 0 }) == true,
              seed.isEmpty || UInt32(seed) != nil else { notice = "Check the steps and seed."; return }
        sending = true
        defer { sending = false }
        do {
            try await workspace.submitImage(member: member.memberId, .init(id: UUID().uuidString.lowercased(),
                operation: sources.isEmpty ? .generate : .edit, prompt: prompt, settings: .init(width: Int(sizes[size].width), height: Int(sizes[size].height), steps: Int(steps), seed: Int(seed)), inputIds: []), images: sources.map(\.data))
            notice = "Request accepted."
        } catch {
            if let saved = try? await workspace.savedImageDraft(member: member.memberId) { pending = saved.pending != false }
            notice = pending ? "Unable to confirm the image request." : "Review the settings before sending again."
        }
    }
}
#endif
