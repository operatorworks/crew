#if os(iOS)
import CrewAPI
import CrewCore
import CoreTransferable
import UniformTypeIdentifiers
import ImageIO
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
    @State private var model = "z-image-turbo"
    @State private var prompt = ""
    @State private var size = 512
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
        models.first { $0.model.rawValue == model }
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Picker("Model", selection: $model) {
                        ForEach(models, id: \.model) { Text($0.label).tag($0.model.rawValue) }
                    }
                    TextField("Describe the image", text: $prompt, axis: .vertical)
                    Picker("Size", selection: $size) {
                        ForEach(profile?.sizes ?? [], id: \.self) { Text("\($0) × \($0)").tag($0) }
                    }
                    TextField("Steps (optional)", text: $steps).keyboardType(.numberPad)
                    TextField("Seed (optional)", text: $seed).keyboardType(.numberPad)
                }
                if let profile, profile.maxInputs > 0 {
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
                        if sources.count < profile.maxInputs {
                            PhotosPicker("Add images", selection: $selection, maxSelectionCount: profile.maxInputs - sources.count,
                                         selectionBehavior: .ordered, matching: .images)
                        }
                    }
                }
                if let notice { Text(verbatim: notice) }
                Button(sources.isEmpty ? "Generate" : "Edit image") { Task { await submit() } }
                    .disabled(sending || profile?.ready != true || prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Section("Recent images") {
                    ForEach(recent, id: \.id) { item in
                        Button {
                            Task {
                                do { let data = try await workspace.sparkConnection().imageContent(item); preview = UIImage(data: data) }
                                catch { notice = "Unable to load the image." }
                            }
                        } label: {
                            VStack(alignment: .leading) {
                                Text(item.model.rawValue)
                                Text("\(item.status.rawValue) · seed \(item.seed)").font(.caption)
                            }
                        }.disabled(item.status != .succeeded)
                    }
                }
                if let preview { Image(uiImage: preview).resizable().scaledToFit() }
            }
            .toolbar { EditButton() }
            .navigationTitle("Images")
            .onChange(of: model) { _, _ in sources = []; preview = nil; size = profile?.sizes.first ?? 512 }
            .task(id: selection) {
                guard !selection.isEmpty else { return }
                let items = selection
                do {
                    for item in items {
                        guard let bytes = try await item.loadTransferable(type: SelectedPhoto.self)?.bytes, bytes.count <= 8*1024*1024,
                              sources.count < (profile?.maxInputs ?? 0),
                              sources.reduce(bytes.count, { $0 + $1.data.count }) <= 32*1024*1024 else { throw CrewFailure.capacity }
                        try Task.checkCancellation()
                        sources.append(.init(data: bytes))
                    }
                } catch { notice = "Unable to import these images." }
                selection = []
            }
            .task {
                do { try await workspace.submitImage(nil) } catch { notice = "Unable to recover the saved image request." }
                while !Task.isCancelled {
                    do {
                        let rest = try workspace.sparkConnection()
                        models = try await rest.imageModels()
                        recent = try await rest.imageGenerations()
                    } catch { notice = "Unable to refresh images." }
                    do { try await Task.sleep(for: .seconds(3)) } catch { break }
                }
            }
        }
    }

    private func submit() async {
        guard !sending, let selected = Components.Schemas.GenerateImageBody.ModelPayload(rawValue: model),
              steps.isEmpty || Int(steps).map({ $0 > 0 }) == true,
              seed.isEmpty || UInt32(seed) != nil else { notice = "Check the steps and seed."; return }
        sending = true
        defer { sending = false }
        do {
            try await workspace.submitImage(.init(id: UUID().uuidString.lowercased(), model: selected,
                operation: sources.isEmpty ? .generate : .edit, prompt: prompt, size: Double(size),
                steps: Int(steps), seed: Int(seed)), images: sources.map(\.data))
            notice = "Request accepted."
        } catch { notice = "Unable to confirm the image request." }
    }
}
#endif
