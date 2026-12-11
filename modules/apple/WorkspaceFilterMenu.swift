import UIKit

private struct WorkspaceFilterOption: Equatable {
  let id: String
  let title: String
}

private struct GroupedFilterMenu: Decodable {
  struct Group: Decodable {
    struct Choice: Decodable { let id: String; let title: String; let selected: Bool }
    let title: String
    let options: [Choice]
  }
  let groups: [Group]
  let reset: Bool
}

private struct FlatFilterChoice: Decodable {
  let id: String
  let title: String
  let selected: Bool
  let color: String
}

final class WorkspaceFilterMenuInstance: ExactNativeInstance {
  private let button = WorkspaceFilterMenuButton(type: .custom)

  init(props: [String: String], events: ExactNativeEvents) throws {
    super.init(events: events)
    button.onSelection = { events.message($0) }
    button.onSize = { events.intrinsicSize($0) }
    try setProps(props)
  }

  override var view: ExactNativeView { button }

  override func setProps(_ props: [String: String]) throws {
    if props["grouped-options"] != nil || props["flat-options"] != nil {
      button.apply(props, options: [])
      return
    }
    guard let query = URLComponents(string: "?" + (props["options-query"] ?? ""))?.queryItems else {
      throw ExactNativeRefusal("filter menu options must be an encoded query")
    }
    let options = query
      .filter { !$0.name.isEmpty || $0.value != nil }
      .map { WorkspaceFilterOption(id: $0.name, title: $0.value ?? "") }
    button.apply(props, options: options)
  }
}

private final class WorkspaceFilterMenuButton: UIButton {
  var onSelection: ((String) -> Void)?
  var onSize: ((CGSize) -> Void)?
  private let glass = UIVisualEffectView()
  private let label = UILabel()
  private let glyph = UIImageView()
  private var leadingFilter = false
  private var glyphSize: CGFloat { leadingFilter ? 15 : 11 }
  private var options: [WorkspaceFilterOption] = []
  private var selectedID = ""
  private var menuTitle = ""
  private var groupedOptions: String?
  private var flatOptions: String?
  private var active = false
  private var selectedFromMenu = false
  private var measuredSize = CGSize.zero
  private var lineHeight: CGFloat = 19

  override init(frame: CGRect) {
    super.init(frame: frame)
    showsMenuAsPrimaryAction = true
    glass.isUserInteractionEnabled = false
    glass.clipsToBounds = true
    glass.layer.cornerRadius = 14
    glass.layer.cornerCurve = .continuous
    addSubview(glass)
    label.numberOfLines = 1
    label.lineBreakMode = .byTruncatingTail
    label.isUserInteractionEnabled = false
    glass.contentView.addSubview(label)
    glyph.contentMode = .scaleAspectFit
    glyph.isUserInteractionEnabled = false
    glass.contentView.addSubview(glyph)
    registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (view: WorkspaceFilterMenuButton, _: UITraitCollection) in
      view.updateTypography()
    }
    registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: WorkspaceFilterMenuButton, _: UITraitCollection) in
      view.updateAppearance()
    }
    updateTypography()
    updateAppearance()
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

  func apply(_ props: [String: String], options nextOptions: [WorkspaceFilterOption]) {
    let nextSelectedID = props["selected-id"] ?? ""
    let nextMenuTitle = props["menu-title"] ?? ""
    let nextGrouped = props["grouped-options"]
    let nextFlat = props["flat-options"]
    if glyph.image == nil || leadingFilter != (nextGrouped != nil) {
      leadingFilter = nextGrouped != nil
      glyph.image = UIImage(systemName: leadingFilter ? "line.3.horizontal.decrease" : "chevron.down", withConfiguration: UIImage.SymbolConfiguration(pointSize: glyphSize))
    }
    if options != nextOptions || selectedID != nextSelectedID || menuTitle != nextMenuTitle || menu == nil || groupedOptions != nextGrouped || flatOptions != nextFlat {
      options = nextOptions
      selectedID = nextSelectedID
      menuTitle = nextMenuTitle
      groupedOptions = nextGrouped
      flatOptions = nextFlat
      if let data = nextGrouped?.data(using: .utf8), let model = try? JSONDecoder().decode(GroupedFilterMenu.self, from: data) {
        var children: [UIMenuElement] = model.groups.map { group in
          UIMenu(title: group.title, children: group.options.map { choice in
            action(choice.id, choice.title, selected: choice.selected)
          })
        }
        let reset = action("reset", "Reset filters", selected: false)
        if !model.reset { reset.attributes = .disabled }
        children.append(reset)
        menu = UIMenu(title: menuTitle, children: children)
      } else if let data = nextFlat?.data(using: .utf8), let choices = try? JSONDecoder().decode([FlatFilterChoice].self, from: data) {
        menu = UIMenu(title: menuTitle, children: choices.map { choice -> UIAction in
          let item = action(choice.id, choice.title, selected: choice.selected)
          if choice.id == "search" { item.image = UIImage(systemName: "magnifyingglass") }
          if choice.color.hasPrefix("#"), choice.color.count == 7, let rgb = UInt32(choice.color.dropFirst(), radix: 16) {
            let tint = UIColor(red: CGFloat((rgb >> 16) & 255) / 255, green: CGFloat((rgb >> 8) & 255) / 255, blue: CGFloat(rgb & 255) / 255, alpha: 1)
            item.image = UIImage(systemName: "circle.fill")?.withTintColor(tint, renderingMode: .alwaysOriginal)
          }
          return item
        })
      } else {
        menu = UIMenu(title: menuTitle, children: options.map { option in
          action(option.id, option.title, selected: option.id == selectedID)
        })
      }
    }
    label.text = props["chip-label"] ?? ""
    let customLabel = props["accessibility-label"]?.trimmingCharacters(in: .whitespacesAndNewlines)
    let chipText = label.text ?? ""
    accessibilityLabel = (customLabel?.isEmpty == false ? customLabel : chipText)
    accessibilityValue = (customLabel?.isEmpty == false && customLabel != chipText && !chipText.isEmpty) ? chipText : nil
    accessibilityIdentifier = props["test-id"]
    let nextActive = props["active"] == "true"
    if active != nextActive {
      active = nextActive
      updateAppearance()
    }
    accessibilityTraits = active ? [.button, .selected] : .button
    updateSize()
  }

  private func updateTypography() {
    let base = UIFont(name: "DMSans-Medium", size: 14) ?? UIFont.systemFont(ofSize: 14, weight: .medium)
    label.font = UIFontMetrics(forTextStyle: .body).scaledFont(for: base, compatibleWith: traitCollection)
    lineHeight = 19 * label.font.pointSize / 14
    updateSize()
  }

  private func action(_ id: String, _ title: String, selected: Bool) -> UIAction {
    UIAction(title: title, state: selected ? .on : .off) { [weak self] _ in
      self?.selectedFromMenu = true
      self?.onSelection?(id)
    }
  }

  private func updateSize() {
    let textSize = label.sizeThatFits(CGSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude))
    let size = CGSize(width: min(180, ceil(textSize.width)) + 21 + 5.25 + glyphSize,
                      height: max(28, max(lineHeight, textSize.height) + 10.5))
    if size != measuredSize {
      measuredSize = size
      invalidateIntrinsicContentSize()
      onSize?(size)
    }
    setNeedsLayout()
  }

  override var intrinsicContentSize: CGSize { measuredSize }

  private func updateAppearance() {
    let dark = traitCollection.userInterfaceStyle == .dark
    let accent = dark
      ? UIColor(red: 52 / 255, green: 107 / 255, blue: 241 / 255, alpha: 1)
      : UIColor(red: 27 / 255, green: 78 / 255, blue: 216 / 255, alpha: 1)
    let foreground = active ? UIColor.white : dark
      ? UIColor(white: 131 / 255, alpha: 1)
      : UIColor(red: 111 / 255, green: 111 / 255, blue: 121 / 255, alpha: 1)
    label.textColor = foreground
    glyph.tintColor = foreground
    if #available(iOS 26.0, *) {
      let effect = UIGlassEffect(style: .regular)
      effect.isInteractive = true
      effect.tintColor = active ? accent : nil
      glass.effect = effect
    } else {
      glass.backgroundColor = active ? accent : dark
        ? UIColor(white: 17 / 255, alpha: 1)
        : UIColor(white: 250 / 255, alpha: 1)
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    glass.frame = bounds
    let textWidth = max(0, min(180, bounds.width - 21 - 5.25 - glyphSize))
    let glyphOnLeft = leadingFilter != (effectiveUserInterfaceLayoutDirection == .rightToLeft)
    label.frame = CGRect(x: 10.5 + (glyphOnLeft ? glyphSize + 5.25 : 0), y: 5.25, width: textWidth, height: max(0, bounds.height - 10.5))
    glyph.frame = CGRect(x: glyphOnLeft ? 10.5 : label.frame.maxX + 5.25, y: (bounds.height - glyphSize) / 2, width: glyphSize, height: glyphSize)
  }

  override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
    bounds.insetBy(dx: -6, dy: -6).contains(point)
  }

  override func contextMenuInteraction(_ interaction: UIContextMenuInteraction, willDisplayMenuFor configuration: UIContextMenuConfiguration, animator: UIContextMenuInteractionAnimating?) {
    selectedFromMenu = false
    super.contextMenuInteraction(interaction, willDisplayMenuFor: configuration, animator: animator)
  }

  override func contextMenuInteraction(_ interaction: UIContextMenuInteraction, previewForHighlightingMenuWithConfiguration configuration: UIContextMenuConfiguration) -> UITargetedPreview? {
    contentPreview()
  }

  override func contextMenuInteraction(_ interaction: UIContextMenuInteraction, previewForDismissingMenuWithConfiguration configuration: UIContextMenuConfiguration) -> UITargetedPreview? {
    selectedFromMenu ? nil : contentPreview()
  }

  private func contentPreview() -> UITargetedPreview? {
    guard glass.window != nil else { return nil }
    let parameters = UIPreviewParameters()
    parameters.backgroundColor = .clear
    parameters.visiblePath = UIBezierPath(roundedRect: glass.bounds, cornerRadius: min(16, glass.bounds.height / 2))
    return UITargetedPreview(view: glass, parameters: parameters)
  }
}
