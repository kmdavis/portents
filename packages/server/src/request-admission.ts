import type { Principal } from "@portents/identity";

export interface RequestScope {
	readonly signal: AbortSignal;
	readonly finished: Promise<void>;
	principal: Principal | undefined;
	track<T>(work: Promise<T>): Promise<T>;
	markDispatchDone(): void;
	markDeliveryDone(): void;
	abort(reason?: unknown): void;
}

export interface RequestAdmission {
	admit(request: Request, archiveTransfer?: boolean): RequestScope | undefined;
	close(): Promise<void>;
	readonly activeCount: number;
}

/** One process-local capacity pool shared by all authenticated API surfaces. */
export function createRequestAdmission(maxRequests = 64, maxArchiveTransfers = 1): RequestAdmission {
	const active = new Set<Scope>();
	let accepting = true;
	let closePromise: Promise<void> | undefined;

	class Scope implements RequestScope {
		readonly controller = new AbortController();
		readonly signal = this.controller.signal;
		readonly finished: Promise<void>;
		principal: Principal | undefined;
		private resolveFinished!: () => void;
		private dispatchDone = false;
		private deliveryDone = false;
		private released = false;
		private pending = 0;
		private readonly onRequestAbort: () => void;

		private readonly request: Request;
		readonly archiveTransfer: boolean;
		constructor(request: Request, archiveTransfer: boolean) {
			this.request = request;
			this.archiveTransfer = archiveTransfer;
			this.finished = new Promise<void>((resolve) => {
				this.resolveFinished = resolve;
			});
			this.onRequestAbort = () => this.abort(request.signal.reason);
			if (request.signal.aborted) this.onRequestAbort();
			else request.signal.addEventListener("abort", this.onRequestAbort, { once: true });
		}

		track<T>(work: Promise<T>): Promise<T> {
			this.pending++;
			return work.finally(() => {
				this.pending--;
				this.maybeFinish();
			});
		}

		markDispatchDone(): void {
			this.dispatchDone = true;
			this.maybeFinish();
		}
		markDeliveryDone(): void {
			this.deliveryDone = true;
			this.maybeFinish();
		}

		abort(reason?: unknown): void {
			if (!this.signal.aborted) this.controller.abort(reason);
		}

		private maybeFinish(): void {
			if (this.released || !this.dispatchDone || !this.deliveryDone || this.pending !== 0) return;
			this.released = true;
			this.request.signal.removeEventListener("abort", this.onRequestAbort);
			active.delete(this);
			this.resolveFinished();
		}
	}

	return {
		get activeCount() {
			return active.size;
		},
		admit(request, archiveTransfer = false) {
			let archives = 0;
			for (const scope of active) if (scope.archiveTransfer) archives++;
			if (!accepting || active.size >= maxRequests || (archiveTransfer && archives >= maxArchiveTransfers)) return undefined;
			const scope = new Scope(request, archiveTransfer);
			active.add(scope);
			return scope;
		},
		close() {
			if (closePromise) return closePromise;
			accepting = false;
			const scopes = [...active];
			for (const scope of scopes) scope.abort(new Error("Server is closing"));
			closePromise = Promise.all(scopes.map((scope) => scope.finished)).then(() => {});
			return closePromise;
		},
	};
}
