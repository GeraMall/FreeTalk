import Foundation

/// Bounds the first room handshake without interrupting an established call's reconnects.
@MainActor
public final class CallJoinDeadline {
    private let sleep: (Duration) async throws -> Void
    private var task: Task<Void, Never>?
    private var generation = 0

    public init(sleep: @escaping (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        self.sleep = sleep
    }

    public func start(after duration: Duration = .seconds(25), onTimeout: @escaping @MainActor () -> Void) {
        cancel()
        let expected = generation
        let sleep = sleep
        task = Task { [weak self] in
            do { try await sleep(duration) } catch { return }
            guard !Task.isCancelled, let self, generation == expected else { return }
            task = nil
            onTimeout()
        }
    }

    public func cancel() {
        generation += 1
        task?.cancel()
        task = nil
    }
}
