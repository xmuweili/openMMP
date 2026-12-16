// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "openmmp",
    platforms: [.iOS("13.0")],
    products: [.library(name: "openmmp", targets: ["openmmp"])],
    targets: [
        .target(name: "openmmp", resources: [.process("Resources/PrivacyInfo.xcprivacy")])
    ]
)
