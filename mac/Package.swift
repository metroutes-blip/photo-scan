// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "photoscan",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(name: "photoscan", path: "Sources/photoscan")
    ]
)
