import ActivityKit
import SwiftUI
import WidgetKit

@main
struct DoopActivityBundle: WidgetBundle {
    var body: some Widget { AgentLiveActivity() }
}

private let brand = Color(red: 0.898, green: 0.325, blue: 0.235)
private let card = Color(red: 0.11, green: 0.11, blue: 0.125)

struct AgentLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: AgentActivityAttributes.self) { context in
            AgentStatusCard(state: context.state, stale: context.isStale)
                .padding(14)
                .frame(maxHeight: 160)
                .fixedSize(horizontal: false, vertical: true)
                .activityBackgroundTint(card)
                .widgetURL(CanvasLink.url(canvasID: context.attributes.canvasID, serverOrigin: context.attributes.serverOrigin))
                .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        BrandRow(agentName: context.state.agentName)
                        AgentCount(count: context.state.activeCount)
                    }.padding(.leading, 6)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    ElapsedTime(state: context.state, stale: context.isStale).padding(.trailing, 6)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    AgentStatusBody(state: context.state, stale: context.isStale)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            } compactLeading: {
                DoopLogo().frame(width: 14, height: 16)
            } compactTrailing: {
                Image(systemName: context.isStale ? "clock" : symbol(context.state)).foregroundStyle(brand)
            } minimal: {
                DoopLogo().frame(width: 14, height: 16)
            }
            .keylineTint(brand)
            .widgetURL(CanvasLink.url(canvasID: context.attributes.canvasID, serverOrigin: context.attributes.serverOrigin))
        }
    }
}

/// The lock screen card: logo and agent badge, then the canvas, phase and progress.
private struct AgentStatusCard: View {
    let state: AgentActivityState
    let stale: Bool
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                BrandRow(agentName: state.agentName)
                Spacer()
                AgentCount(count: state.activeCount)
                ElapsedTime(state: state, stale: stale)
            }
            AgentStatusBody(state: state, stale: stale)
        }.foregroundStyle(.white)
    }
}

private struct AgentStatusBody: View {
    let state: AgentActivityState
    let stale: Bool
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            let canvas = Text(state.canvasName).font(.subheadline).foregroundStyle(.white.opacity(0.75))
            let phase = Text(stale ? "Status needs updating" : title(state)).font(.title2.weight(.semibold))
            ViewThatFits(in: .vertical) {
                VStack(alignment: .leading, spacing: 0) {
                    canvas
                    phase
                }
                HStack(alignment: .firstTextBaseline) {
                    phase.layoutPriority(1)
                    Spacer(minLength: 8)
                    canvas
                }
            }.lineLimit(1)
            if stale {
                Caption(text: "Open Doop for the latest agent status.")
            } else if state.phase == "working" {
                StepLog(previous: state.steps?.last, current: state.status).layoutPriority(1)
            } else if state.isActive {
                Caption(text: state.status)
            } else if state.phase == "failed" {
                Caption(text: state.status).layoutPriority(1)
                Text("Open Canvas").font(.footnote.weight(.semibold))
            } else {
                let action = Text("View Canvas")
                ViewThatFits(in: .vertical) {
                    action.font(.subheadline.weight(.medium))
                        .frame(maxWidth: .infinity).padding(.vertical, 7)
                        .background(brand, in: ContainerRelativeShape())
                    action.font(.footnote.weight(.semibold))
                }
            }
        }.foregroundStyle(.white)
    }
}

/// The Doop logo and a badge for the agent at work, like a tiny avatar row.
private struct BrandRow: View {
    let agentName: String
    var body: some View {
        HStack(spacing: 6) {
            DoopLogo().frame(width: 15, height: 18)
            ZStack {
                Circle().fill(.white.opacity(0.16))
                if AgentMark.brand(for: agentName) == "doop" {
                    Image(systemName: "person.fill").font(.system(size: 10)).foregroundStyle(.white.opacity(0.7))
                } else {
                    MarkShape(AgentMark.path(for: agentName)).fill(.white.opacity(0.85)).padding(5)
                }
            }.frame(width: 20, height: 20)
        }
    }
}

private struct AgentCount: View {
    let count: Int
    var body: some View {
        if count > 1 {
            let label = Text("\(count) agents")
            ViewThatFits(in: .horizontal) {
                label
                Text("\(count)").accessibilityLabel(label)
            }.font(.caption).foregroundStyle(.white.opacity(0.6)).lineLimit(1)
        }
    }
}

private struct ElapsedTime: View {
    let state: AgentActivityState
    let stale: Bool
    var body: some View {
        if state.isActive && !stale {
            Text(Date(timeIntervalSince1970: state.startedAt), style: .timer).monospacedDigit()
                .font(.caption).foregroundStyle(.white.opacity(0.6)).lineLimit(1)
                .multilineTextAlignment(.trailing).frame(maxWidth: 64, alignment: .trailing)
        }
    }
}

private struct StepLog: View {
    let previous: String?
    let current: String
    var body: some View {
        let status = HStack(spacing: 9) {
            Circle().fill(.white).frame(width: 6, height: 6)
                .frame(width: 16, height: 16).background(brand, in: Circle())
                .background(brand.opacity(0.25), in: Circle().inset(by: -3))
            Text(current).fontWeight(.medium).lineLimit(2)
                .alignmentGuide(VerticalAlignment.center) { text in
                    let wrappedHeight = text[.lastTextBaseline] - text[.firstTextBaseline]
                    return (text.height - wrappedHeight) / 2
                }
        }
        ViewThatFits {
            if let previous {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 9) {
                        Image(systemName: "checkmark").font(.system(size: 8, weight: .heavy)).foregroundStyle(brand)
                            .frame(width: 16, height: 16).background(brand.opacity(0.18), in: Circle())
                        Text(previous).foregroundStyle(.white.opacity(0.5)).lineLimit(1)
                    }
                    status
                }
            }
            status
        }.font(.footnote).padding(.vertical, 3)
    }
}

private struct Caption: View {
    let text: String
    var body: some View {
        Text(text).font(.footnote).foregroundStyle(.white.opacity(0.8)).lineLimit(2)
    }
}

private struct DoopLogo: View {
    var body: some View { MarkShape(AgentMark.doopMark()).fill(brand) }
}

/// Fits a mark into the view's bounds, keeping its aspect ratio.
private struct MarkShape: Shape {
    let mark: Path
    init(_ cgPath: CGPath) { mark = Path(cgPath) }
    func path(in rect: CGRect) -> Path {
        let box = mark.boundingRect
        guard box.width > 0, box.height > 0 else { return Path() }
        let scale = min(rect.width / box.width, rect.height / box.height)
        let transform = CGAffineTransform(translationX: rect.midX - box.midX * scale, y: rect.midY - box.midY * scale)
            .scaledBy(x: scale, y: scale)
        return mark.applying(transform)
    }
}

private func title(_ state: AgentActivityState) -> String {
    switch state.phase {
    case "working": "Working"
    case "queued": "Waiting for an agent"
    case "failed": "Needs attention"
    default: "Design ready"
    }
}

private func symbol(_ state: AgentActivityState) -> String {
    switch state.phase {
    case "working": "sparkles"
    case "queued": "clock"
    case "failed": "exclamationmark.circle"
    default: "checkmark.circle.fill"
    }
}
