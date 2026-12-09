import Foundation

struct Lock: Decodable { let pins: [Pin] }
struct Pin: Decodable {
    struct State: Decodable { let revision: String }
    let identity: String
    let location: String
    let state: State
    var key: String { identity + "|" + location + "|" + state.revision }
}
func fail() -> Never {
    FileHandle.standardError.write(Data("Swift dependency pins differ from CrewKit/Package.resolved.\n".utf8))
    exit(1)
}
guard CommandLine.arguments.count == 3 else { fail() }
do {
    let locks = try CommandLine.arguments.dropFirst().map { path -> Lock in
        let data = try Data(contentsOf: URL(fileURLWithPath: path))
        guard data.count <= 262_144 else { fail() }
        return try JSONDecoder().decode(Lock.self, from: data)
    }
    guard Set(locks[0].pins.map(\.identity)).count == locks[0].pins.count,
          Set(locks[1].pins.map(\.identity)).count == locks[1].pins.count,
          locks[0].pins.map(\.key).sorted() == locks[1].pins.map(\.key).sorted() else { fail() }
    print("Verified exact Swift package revisions")
} catch { fail() }
