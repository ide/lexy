// Stands in for what BackgroundRefresh.swift uses of Exact's module of this name, and keeps what it is asked. The iOS build
// compiles that file against the real one.
public enum ExactBackgroundNetworkConstraint: Sendable { case any, connected, unmetered }

public struct ExactBackgroundConstraints: Sendable {
    public let network: ExactBackgroundNetworkConstraint

    public init(network: ExactBackgroundNetworkConstraint) {
        self.network = network
    }
}

public struct ExactBackgroundSyncRequest: Sendable {
    public let taskId: String
    public let accountId: String
    public let minIntervalMs: Int64
    public let constraints: ExactBackgroundConstraints

    public init(taskId: String, accountId: String, minIntervalMs: Int64, constraints: ExactBackgroundConstraints) {
        self.taskId = taskId
        self.accountId = accountId
        self.minIntervalMs = minIntervalMs
        self.constraints = constraints
    }
}

public final class ExactBackgroundCoordinator: @unchecked Sendable {
    /// Hears each change of the schedule: the request, or nil when there is to be none
    public var onChange: ((ExactBackgroundSyncRequest?) -> Void)?

    public init() {}

    public func registerSync(_ request: ExactBackgroundSyncRequest) throws { onChange?(request) }

    public func unregisterSync(taskId: String) throws -> Bool {
        onChange?(nil)
        return true
    }
}
