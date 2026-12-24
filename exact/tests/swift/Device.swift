// What the device answers, for a program that is no app. The linker takes these functions for the system's own in the code
// under test, which therefore needs no hook for its tests. They make a module of their own, as a file cannot both call and
// replace a C function.
import Foundation
import Security

public enum Device {
    nonisolated(unsafe) public static var isReduceMotionEnabled = false
    /// What VoiceOver was given to say
    nonisolated(unsafe) public static var announced: [String] = []
    nonisolated(unsafe) public static var keychain = Keychain()
}

/// The time for the code under test, which only a test moves
public enum Clock {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var time = DispatchTime.now()
    nonisolated(unsafe) private static var delayed: [(due: DispatchTime, work: @Sendable () -> Void)] = []

    public static var now: DispatchTime { lock.withLock { time } }

    /// Does `work` at that time, or at once when it is past
    public static func wait(until due: DispatchTime, _ work: @escaping @Sendable () -> Void) {
        let isPast = lock.withLock {
            if due > time { delayed.append((due, work)) }
            return due <= time
        }
        if isPast { work() }
    }

    /// Does what is due by then, on this thread
    public static func advance(_ seconds: Double) {
        let end = now + seconds
        // Seconds can add up to a nanosecond less
        while let work = next(until: end + .microseconds(1)) { work() }
        lock.withLock { time = max(time, end) }
    }

    /// Lets time pass as while iOS has the app suspended, after which every delay ends late
    public static func suspend(_ seconds: Double) {
        lock.withLock { time = time + seconds }
    }

    public static func reset() {
        lock.withLock { delayed = [] }
    }

    private static func next(until end: DispatchTime) -> (@Sendable () -> Void)? {
        lock.withLock {
            guard let first = delayed.indices.min(by: { delayed[$0].due < delayed[$1].due }), delayed[first].due <= end else { return nil }
            let (due, work) = delayed.remove(at: first)
            time = max(time, due)
            return work
        }
    }
}

/// The Keychain in memory, since the real one refuses a program without a signature
public final class Keychain {
    public struct Item {
        public var value: Data
        public var accessible: String

        public init(value: Data, accessible: String = "") {
            self.value = value
            self.accessible = accessible
        }
    }

    /// By account, in the service of this program
    public var items: [String: Item] = [:]
    /// What the next calls fail with, if anything
    public var failure: OSStatus?
    /// Runs on the thread that updates an item, before it does
    public var beforeUpdate: (() -> Void)?

    public init(_ values: [String: String] = [:]) {
        items = values.mapValues { Item(value: Data($0.utf8)) }
    }

    fileprivate func account(_ query: CFDictionary) -> String {
        let query = query as! [CFString: Any]
        precondition(query[kSecClass] as! CFString == kSecClassGenericPassword)
        precondition(query[kSecAttrService] as! String == Bundle.main.bundleIdentifier ?? "")
        precondition(query[kSecUseDataProtectionKeychain] as! Bool, "the Mac would use its login Keychain")
        return query[kSecAttrAccount] as! String
    }

    fileprivate func write(_ fields: CFDictionary, to account: String) {
        let fields = fields as! [CFString: Any]
        items[account] = Item(value: fields[kSecValueData] as! Data, accessible: fields[kSecAttrAccessible] as! String)
    }
}

@_cdecl("SecItemCopyMatching")
public func copyMatching(_ query: CFDictionary, _ result: UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus {
    if let failure = Device.keychain.failure { return failure }
    guard let item = Device.keychain.items[Device.keychain.account(query)] else { return errSecItemNotFound }
    result?.pointee = item.value as CFData
    return errSecSuccess
}

@_cdecl("SecItemUpdate")
public func update(_ query: CFDictionary, _ fields: CFDictionary) -> OSStatus {
    if let failure = Device.keychain.failure { return failure }
    let account = Device.keychain.account(query)
    guard Device.keychain.items[account] != nil else { return errSecItemNotFound }
    Device.keychain.beforeUpdate?()
    Device.keychain.write(fields, to: account)
    return errSecSuccess
}

@_cdecl("SecItemAdd")
public func add(_ fields: CFDictionary, _ result: UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus {
    if let failure = Device.keychain.failure { return failure }
    let account = Device.keychain.account(fields)
    guard Device.keychain.items[account] == nil else { return errSecDuplicateItem }
    Device.keychain.write(fields, to: account)
    return errSecSuccess
}

@_cdecl("SecItemDelete")
public func delete(_ query: CFDictionary) -> OSStatus {
    if let failure = Device.keychain.failure { return failure }
    return Device.keychain.items.removeValue(forKey: Device.keychain.account(query)) == nil ? errSecItemNotFound : errSecSuccess
}

@_cdecl("UIAccessibilityIsReduceMotionEnabled")
public func isReduceMotionEnabled() -> Bool { Device.isReduceMotionEnabled }

@_cdecl("UIAccessibilityPostNotification")
public func post(_ notification: UInt32, _ argument: AnyObject?) {
    if let words = argument as? String { Device.announced.append(words) }
}
