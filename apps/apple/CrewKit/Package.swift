// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "CrewKit",
    platforms: [.macOS(.v26), .iOS(.v26)],
    products: [
        .library(name: "CrewAPI", targets: ["CrewAPI"]),
        .library(name: "CrewCore", targets: ["CrewCore"]),
        .library(name: "CrewViews", targets: ["CrewViews"]),
    ],
    dependencies: [
        .package(url: "https://github.com/apple/swift-collections", revision: "98ef3c98609a1e31b7e157b5b619579001a789d6"),
        .package(url: "https://github.com/apple/swift-http-types", revision: "bff4b6903cdc99dda49649dd52f46c11cfd3ed50"),
        .package(url: "https://github.com/mattsp1290/swift-foundation.git", revision: "768e8eacf1cb530cab83a54894755ea6f639b0f0"),
        .package(url: "https://github.com/mattsp1290/ag-ui-swift.git", revision: "9412aab2549e06e165ada85fe6346b9b6e5a0f2b"),
        .package(url: "https://github.com/apple/swift-openapi-runtime.git", revision: "62595194f7d5951ef32129b15c0790ef24886867"),
        .package(url: "https://github.com/apple/swift-openapi-urlsession.git", revision: "08796d36c99ad2318929bfa1d1e40f82194b65cc"),
    ],
    targets: [
        .target(name: "CrewAPI", dependencies: [
            .product(name: "OpenAPIRuntime", package: "swift-openapi-runtime"),
            .product(name: "OpenAPIURLSession", package: "swift-openapi-urlsession"),
        ]),
        .target(name: "CrewCore", dependencies: [
            "CrewAPI",
            .product(name: "HTTPTypes", package: "swift-http-types"),
            .product(name: "OpenAPIRuntime", package: "swift-openapi-runtime"),
            .product(name: "OpenAPIURLSession", package: "swift-openapi-urlsession"),
            .product(name: "AgentPresentation", package: "swift-foundation"),
            .product(name: "AGUICore", package: "ag-ui-swift"),
            .product(name: "AgentViews", package: "swift-foundation", condition: .when(platforms: [.macOS,.iOS])),
            .product(name: "AGUIClient", package: "ag-ui-swift", condition: .when(platforms: [.macOS,.iOS])),
        ]),
        .target(name: "CrewViews", dependencies: [
            "CrewCore", "CrewAPI",
            .product(name: "AgentViews", package: "swift-foundation", condition: .when(platforms: [.macOS,.iOS])),
            .product(name: "AgentPresentation", package: "swift-foundation"),
        ]),
        .testTarget(name: "CrewCoreTests", dependencies: ["CrewCore"], resources: [.copy("Fixtures")]),
    ],
    swiftLanguageModes: [.v6]
)
