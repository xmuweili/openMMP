import Flutter
import UIKit

@available(iOS 16, *)
final class PasteButtonFactory: NSObject, FlutterPlatformViewFactory {
  private let messenger: FlutterBinaryMessenger

  init(messenger: FlutterBinaryMessenger) {
    self.messenger = messenger
  }

  func create(withFrame frame: CGRect, viewIdentifier id: Int64, arguments: Any?) -> FlutterPlatformView {
    PasteButton(frame: frame, channel: FlutterMethodChannel(name: "openmmp/paste/\(id)", binaryMessenger: messenger))
  }
}

/// Apple's paste button. iOS hands over the clipboard when a person taps it, and not before.
///
/// If the label cannot be read well, iOS shows an empty box that does nothing.
/// Hence the plain colours, and the size: the label depends on the language and
/// the text size, and only the button knows how much room it needs, once it is
/// on screen.
@available(iOS 16, *)
private final class PasteButton: UIView, FlutterPlatformView {
  private let channel: FlutterMethodChannel
  private let control: UIPasteControl
  private var reported = CGSize.zero

  init(frame: CGRect, channel: FlutterMethodChannel) {
    let look = UIPasteControl.Configuration()
    look.cornerStyle = .capsule
    look.baseBackgroundColor = .systemBlue
    look.baseForegroundColor = .white
    self.channel = channel
    control = UIPasteControl(configuration: look)
    super.init(frame: frame)
    pasteConfiguration = UIPasteConfiguration(forAccepting: NSString.self)
    control.target = self
    control.translatesAutoresizingMaskIntoConstraints = false
    addSubview(control)
    NSLayoutConstraint.activate([
      control.centerXAnchor.constraint(equalTo: centerXAnchor),
      control.centerYAnchor.constraint(equalTo: centerYAnchor),
    ])
  }

  required init?(coder: NSCoder) { nil }

  func view() -> UIView { self }

  override func layoutSubviews() {
    super.layoutSubviews()
    let size = control.bounds.size
    guard size != reported, size.width > 0, size.height > 0 else { return }
    reported = size
    channel.invokeMethod("size", arguments: [Double(size.width), Double(size.height)])
  }

  override func paste(itemProviders: [NSItemProvider]) {
    _ = itemProviders.first?.loadObject(ofClass: NSString.self) { [channel] text, _ in
      DispatchQueue.main.async { channel.invokeMethod("pasted", arguments: text as? String) }
    }
  }
}
