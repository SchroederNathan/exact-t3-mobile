import SwiftUI
import UIKit

private struct UsageChartPeriod: Decodable, Identifiable, Equatable {
  struct Segment: Decodable, Equatable {
    let provider: String
    let cost: Double
    let tokens: Double
  }
  let id: String
  let label: String
  let segments: [Segment]
}

private final class UsagePlotModel: ObservableObject {
  @Published var periods: [UsageChartPeriod] = []
  @Published var showsCost = true
}

private struct UsagePlot: View {
  @ObservedObject var model: UsagePlotModel
  @Environment(\.colorScheme) var scheme
  @Environment(\.accessibilityReduceMotion) var reduceMotion

  private func color(_ provider: String) -> Color {
    let hex: Int
    switch provider {
    case "codex": hex = scheme == .dark ? 0xe6e6e6 : 0x3c3c43
    case "claude": hex = 0xd97757
    case "grok": hex = scheme == .dark ? 0xa1a1aa : 0x52525b
    case "cursor": hex = 0x8b8b8b
    case "opencode": hex = 0x5b9bbd
    case "antigravity": hex = 0x8c7bd1
    case "pi": hex = 0x4d9f8a
    case "muse": hex = 0x0866ff
    default: return .secondary
    }
    return Color(
      red: Double(hex >> 16) / 255,
      green: Double((hex >> 8) & 255) / 255,
      blue: Double(hex & 255) / 255
    )
  }

  private func amount(_ segment: UsageChartPeriod.Segment) -> Double {
    model.showsCost ? segment.cost : segment.tokens
  }

  private var maxTotal: Double {
    model.periods.reduce(0.0) { best, period in
      let sum = period.segments.reduce(0.0) { $0 + max(0, amount($1)) }
      return max(best, sum)
    }
  }

  private func segmentHeights(
    for segments: [UsageChartPeriod.Segment],
    periodSum: Double,
    barHeight: CGFloat
  ) -> [CGFloat] {
    guard !segments.isEmpty, periodSum > 0, barHeight > 0 else { return [] }
    let count = CGFloat(segments.count)
    if barHeight <= count {
      return Array(repeating: barHeight / count, count: segments.count)
    }
    let remaining = barHeight - count
    return segments.map { segment in
      1 + remaining * CGFloat(max(0, amount(segment)) / periodSum)
    }
  }

  private func tokenCountLabel(_ value: Double) -> String {
    guard value.isFinite, value > 0 else { return "0 tokens" }
    let formatted = value.rounded().formatted(.number.precision(.fractionLength(0)))
    return "\(formatted) tokens"
  }

  var body: some View {
    GeometryReader { proxy in
      let totalHeight = max(0, proxy.size.height)
      let peak = maxTotal
      HStack(alignment: .bottom, spacing: 1) {
        ForEach(model.periods) { period in
          let nonEmpty = period.segments.filter { amount($0) > 0 }
          let periodSum = nonEmpty.reduce(0.0) { $0 + amount($1) }
          let barHeight = peak > 0 && periodSum > 0
            ? min(totalHeight, max(2, totalHeight * CGFloat(periodSum / peak)))
            : 0
          let ordered = Array(nonEmpty.reversed())
          let heights = segmentHeights(for: ordered, periodSum: periodSum, barHeight: barHeight)
          VStack(spacing: 0) {
            Spacer(minLength: 0)
            if barHeight > 0 {
              VStack(spacing: 0) {
                ForEach(Array(ordered.enumerated()), id: \.element.provider) { index, segment in
                  Rectangle()
                    .fill(color(segment.provider))
                    .frame(height: heights[index])
                }
              }
              .frame(maxWidth: .infinity)
              .frame(height: barHeight)
              .clipShape(
                UnevenRoundedRectangle(
                  topLeadingRadius: 2,
                  bottomLeadingRadius: 0,
                  bottomTrailingRadius: 0,
                  topTrailingRadius: 2
                )
              )
            }
          }
          .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
          .accessibilityElement(children: .ignore)
          .accessibilityLabel(period.label)
          .accessibilityValue(
            model.showsCost
              ? (periodSum.isFinite ? periodSum : 0).formatted(.currency(code: "USD"))
              : tokenCountLabel(periodSum)
          )
        }
      }
      .frame(width: proxy.size.width, height: proxy.size.height, alignment: .bottom)
      .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: model.showsCost)
    }
  }
}

final class UsageChartInstance: ExactNativeInstance {
  private let model = UsagePlotModel()
  private lazy var content = MainActor.assumeIsolated { [model] in
    UIHostingConfiguration { UsagePlot(model: model) }.margins(.all, 0).makeContentView()
  }
  private var series: String?

  init(props: [String: String], events: ExactNativeEvents) throws {
    super.init(events: events)
    try setProps(props)
  }

  override var view: ExactNativeView { content }

  override func setProps(_ props: [String: String]) throws {
    let next = props["series"] ?? "[]"
    if series != next {
      model.periods = try JSONDecoder().decode([UsageChartPeriod].self, from: Data(next.utf8))
      series = next
    }
    let cost = props["metric"] == "Cost"
    if model.showsCost != cost { model.showsCost = cost }
  }
}
