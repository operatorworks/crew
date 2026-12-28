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
            return SelectedPhoto(bytes: bytes)
        }
    }

    func prepared(types: [String], maxBytes: Int) throws -> Data {
        let png = bytes.starts(with: [137,80,78,71,13,10,26,10])
        let jpeg = bytes.starts(with: [255,216,255])
        if (png && types.contains("image/png") || jpeg && types.contains("image/jpeg")) && bytes.count <= maxBytes {
            return bytes
        }
        guard let image = UIImage(data: bytes) else { throw CrewFailure.invalidInput }
        if types.contains("image/png"), let data = image.pngData(), data.count <= maxBytes { return data }
        if types.contains("image/jpeg"), let data = image.jpegData(compressionQuality: 0.9), data.count <= maxBytes { return data }
        throw CrewFailure.capacity
    }
}

struct CrewImagesView: View {
    let workspace: CrewWorkspace
    @State private var models: [Components.Schemas.ListImageModelsResponse.ModelsPayloadPayload] = []
    @State private var pageStarts: [String] = []
    @State private var acceptedID = ""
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

    @State private var selectedCandidateID: String?
    @State private var change = ""
    private var generateVaries: Bool {
        guard let action = profile?.actions.generate else { return false }
        return supportsVariation(action.seed?.min, action.seed?.max, action.backendRandomness)
    }
    private var editVaries: Bool {
        guard let action = profile?.actions.edit else { return false }
        return supportsVariation(action.seed?.min, action.seed?.max, action.backendRandomness)
    }
    private func supportsVariation(_ min: Int?, _ max: Int?, _ random: Bool?) -> Bool {
        if let min, let max { return max - min >= 3 }
        return random == true
    }
    @State private var pending = false
    private struct ActionControls {
        let variation: Bool
        let sizes: [CGSize]
        let defaultSize: CGSize
        let steps: ClosedRange<Int>?
        let seed: ClosedRange<Int>?
        let maxPromptBytes: Int
    }
    private var controls: ActionControls? {
        if sources.isEmpty {
            guard let action = profile?.actions.generate else { return nil }
            return ActionControls(variation: generateVaries, sizes: action.dimensions.map { CGSize(width: $0.width, height: $0.height) },
                defaultSize: CGSize(width: action.defaults.width, height: action.defaults.height),
                steps: action.steps.flatMap { bounds($0.min, $0.max) }, seed: action.seed.flatMap { bounds($0.min, $0.max) },
                maxPromptBytes: action.maxPromptBytes)
        }
        guard let action = profile?.actions.edit else { return nil }
        return ActionControls(variation: editVaries, sizes: action.dimensions.map { CGSize(width: $0.width, height: $0.height) },
            defaultSize: CGSize(width: action.defaults.width, height: action.defaults.height),
            steps: action.steps.flatMap { bounds($0.min, $0.max) }, seed: action.seed.flatMap { bounds($0.min, $0.max) },
            maxPromptBytes: action.maxPromptBytes)
    }
    private func bounds(_ low: Int, _ high: Int) -> ClosedRange<Int>? { low <= high ? low...high : nil }
    private var sizes: [CGSize] { controls?.sizes ?? [] }
    private var settingsValid: Bool {
        guard let controls, controls.variation, sizes.indices.contains(size) else { return false }
        func valid(_ text: String, _ range: ClosedRange<Int>?) -> Bool {
            guard let range, !text.isEmpty else { return true }
            return Int(text).map(range.contains) == true
        }
        return valid(steps, controls.steps) && valid(seed, controls.seed) && prompt.utf8.count <= controls.maxPromptBytes
            && (sources.isEmpty || (sources.count >= (profile?.actions.edit?.inputs?.min ?? 1) && sources.count <= maxInputs))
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
                    if controls?.steps != nil {
                        LabeledContent("Steps") { TextField("Default", text: $steps).keyboardType(.numberPad) }
                    }
                    if controls?.seed != nil {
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
                if controls?.variation == false { Text("This action has no qualified four-image variation settings.") }
                if let notice { Text(verbatim: notice) }
                if pending {
                    Button("Retry saved request") { Task { await recover() } }
                }
                Button(sources.isEmpty ? "Generate four" : "Edit into four") { Task { await submit() } }
                    .disabled(!settingsValid || pending || sending || profile?.state != .ready || prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Section("Recent images") {
                    if !pageStarts.isEmpty {
                        Button("Newer batches") { pageStarts.removeLast(); recent = [] }
                    }
                    ForEach(recent, id: \.id) { item in
                        if item.slot == 0 {
                            Button("Another four") { Task { await derived(item, iterate: false) } }
                                .disabled(sending || pending || profile?.state != .ready || !(item.repeatAction == .edit ? editVaries : item.repeatAction == .generate && generateVaries))
                        }
                        Button {
                            Task {
                                do { let data = try await workspace.imageConnection().imageContent(item); preview = UIImage(data: data) }
                                catch { notice = "Unable to load the image." }
                            }
                        } label: {
                            VStack(alignment: .leading) {
                                if let encoded = item.thumbnail, let data = Data(base64Encoded: encoded), let thumb = UIImage(data: data) {
                                    Image(uiImage: thumb).resizable().scaledToFit().frame(height: 80)
                                }
                                Text("Candidate \(item.slot + 1) of 4")
                                if item.bytes != nil { Text(item.summary ?? "Summary unavailable") }
                                if item.evidence == "resource_exhausted" { Text("The image backend ran out of memory.") }
                                else { Text(item.evidence == "not_started" ? "Never started" : item.status.rawValue) }
                                Text("\(item.settings.width) × \(item.settings.height)").font(.caption)
                            }
                        }.disabled(item.bytes == nil)
                        if item.bytes != nil {
                            if let edit = profile?.actions.edit, let limits = edit.inputs, limits.min == 1,
                               editVaries,
                               limits.types.contains(where: { $0.rawValue == "image/png" }), (item.bytes ?? 0) <= limits.maxBytes {
                                Button("Iterate on candidate \(item.slot + 1)") { selectedCandidateID = item.id; change = "" }
                                if selectedCandidateID == item.id {
                                    TextField("Describe the change", text: $change, axis: .vertical)
                                    Button("Generate four variations") { Task { await derived(item, iterate: true) } }
                                        .disabled(sending || pending || profile?.state != .ready || change.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                                }
                            } else { Text("This model cannot edit this picture.").font(.caption) }
                            Button("Delete picture", role: .destructive) { Task { do {
                                try await workspace.imageConnection().deleteImage(member: member.memberId, id: item.id)
                                preview = nil
                            } catch { notice = "Unable to delete this picture." } } }
                        } else if item.status == .waiting || item.status == .running {
                            Button("Cancel remaining candidates") { Task { do {
                                try await workspace.imageConnection().cancelImage(member: member.memberId, id: item.batchId)
                            } catch { notice = "Unable to confirm cancellation." } } }
                        }
                    }
                }
                if recent.count == 64, let last = recent.last {
                    Button("Older batches") { pageStarts.append(last.batchId); recent = [] }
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
                if old.isEmpty || !values.indices.contains(size) { size = (controls?.defaultSize).flatMap { values.firstIndex(of: $0) } ?? 0 }
            }
            .task(id: selection) {
                guard !selection.isEmpty else { return }
                let items = selection
                do {
                    for item in items {
                        guard let photo = try await item.loadTransferable(type: SelectedPhoto.self),
                              let limits = profile?.actions.edit?.inputs else { throw CrewFailure.invalidInput }
                        let bytes = try photo.prepared(types: limits.types.map(\.rawValue), maxBytes: limits.maxBytes)
                        guard sources.count < maxInputs,
                              sources.reduce(bytes.count, { $0 + $1.data.count }) <= 32*1024*1024 else { throw CrewFailure.capacity }
                        try Task.checkCancellation()
                        sources.append(.init(data: bytes))
                    }
                } catch { notice = "Unable to import these images." }
                selection = []
            }
            .task { await recover() }
            .task(id: pageStarts + [acceptedID]) {
                while !Task.isCancelled {
                    do {
                        let rest = try workspace.imageConnection()
                        models = try await rest.imageModels()
                        let page = try await rest.imageGenerations(member: member.memberId, before: pageStarts.last)
                        try Task.checkCancellation()
                        recent = page
                    } catch {
                        if Task.isCancelled { return }
                        notice = "Unable to refresh images."
                    }
                    do { try await Task.sleep(for: .seconds(3)) } catch { break }
                }
            }
        }
    }

    private func recover() async {
        guard !sending else { return }
        sending = true
        defer { sending = false }
        do {
            guard let draft = try await workspace.savedImageDraft(member: member.memberId) else { pending = false; return }
            let rest = try workspace.imageConnection()
            models = try await rest.imageModels()
            if let candidate = draft.request.selectedCandidate {
                selectedCandidateID = candidate
                change = draft.request.prompt
            } else if draft.request.parentBatch == nil {
                prompt = draft.request.prompt
                sources = draft.images.map { Source(data: $0) }
                steps = draft.request.settings.steps.map(String.init) ?? ""
                seed = draft.request.settings.seed.map(String.init) ?? ""
                size = sizes.firstIndex { Int($0.width) == draft.request.settings.width && Int($0.height) == draft.request.settings.height } ?? 0
            }
            pending = draft.pending
            if pending {
                try await workspace.submitImage(member: member.memberId, nil)
                pending = false
                pageStarts = []
                acceptedID = draft.request.id
                notice = "Request accepted."
            }
        } catch {
            await submissionFailed(error)
        }
    }

    private func derived(_ item: Components.Schemas.GenerateImageResponse, iterate: Bool) async {
        guard !sending, !pending, profile?.state == .ready else { return }
        sending = true
        defer { sending = false }
        do {
            var request = Components.Schemas.GenerateImageBody(id: UUID().uuidString.lowercased(),
                operation: iterate ? .iterate : ._repeat, prompt: iterate ? change : "", settings: .init(), inputIds: [])
            request.parentBatch = item.batchId
            request.selectedCandidate = iterate ? item.id : nil
            try await workspace.submitImage(member: member.memberId, request)
            pageStarts = []
            acceptedID = request.id
            selectedCandidateID = nil
            notice = "Four candidates requested."
        } catch {
            await submissionFailed(error)
        }
    }

    private func submissionFailed(_ error: Error) async {
        do { pending = try await workspace.savedImageDraft(member: member.memberId)?.pending ?? false }
        catch { pending = true }
        switch error {
        case CrewWorkspace.ImageCapacity.generation: notice = "Image capacity reached. Try again later."
        case CrewWorkspace.ImageCapacity.upload: notice = "Image upload capacity reached. Try again later."
        case CrewWorkspace.ImageCapacity.inputs: notice = "Choose fewer or smaller input images."
        case CrewFailure.invalidInput: notice = "Review the settings before sending again."
        default: notice = pending ? "Unable to confirm the image request." : "Unable to submit the image request."
        }
    }

    private func submit() async {
        guard !sending, !pending else { return }
        guard settingsValid, let controls else { notice = "Check the steps and seed."; return }
        sending = true
        defer { sending = false }
        do {
            let id = UUID().uuidString.lowercased()
            try await workspace.submitImage(member: member.memberId, .init(id: id,
                operation: sources.isEmpty ? .generate : .edit, prompt: prompt, settings: .init(width: Int(sizes[size].width), height: Int(sizes[size].height), steps: controls.steps == nil ? nil : Int(steps), seed: controls.seed == nil ? nil : Int(seed)), inputIds: []), images: sources.map(\.data))
            pageStarts = []
            acceptedID = id
            notice = "Request accepted."
        } catch {
            await submissionFailed(error)
        }
    }
}
#endif
