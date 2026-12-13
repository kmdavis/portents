import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRequestAdmission } from "./request-admission.ts";
import { FederatedIdentityProvider, LocalCredentialProvider } from "@portents/identity";
import type { Storage } from "@portents/core";
import { createServerApp } from "./app.ts";
import { PROTOCOL_VERSION } from "@portents/client/protocol";
import { SqliteStorage } from "./sqlite-storage.ts";

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}

describe("request admission lifecycle", () => {
	it("enforces one shared capacity pool and the archive transfer sublimit", async () => {
		const admission = createRequestAdmission(2, 1);
		const first = admission.admit(new Request("http://localhost/one"), true)!;
		const second = admission.admit(new Request("http://localhost/two"))!;
		assert.equal(admission.admit(new Request("http://localhost/three")), undefined);
		assert.equal(admission.admit(new Request("http://localhost/archive"), true), undefined);
		first.markDispatchDone();
		first.markDeliveryDone();
		await first.finished;
		const replacementArchive = admission.admit(new Request("http://localhost/archive"), true);
		assert.ok(replacementArchive);
		second.markDispatchDone();
		second.markDeliveryDone();
		replacementArchive.markDispatchDone();
		replacementArchive.markDeliveryDone();
		await Promise.all([second.finished, replacementArchive.finished]);
		await admission.close();
	});

	it("cancels an in-flight HTTP body read when the client aborts", async () => {
		const storage = new SqliteStorage(":memory:");
		const issued = await new LocalCredentialProvider(storage).issue("body-reader");
		const app = createServerApp(storage);
		const controller = new AbortController();
		const pulling = deferred();
		const cancelled = deferred();
		let pulls = 0;
		const body = new ReadableStream<Uint8Array>({
			pull() {
				pulls++;
				if (pulls === 2) pulling.resolve();
			},
			cancel() {
				cancelled.resolve();
			},
		});
		try {
			const responsePromise = app.fetch(
				new Request("http://localhost/api/commands", {
					method: "POST",
					headers: { authorization: `Bearer ${issued.credential}`, "content-type": "application/json" },
					body,
					signal: controller.signal,
					duplex: "half",
				} as RequestInit & { duplex: "half" }),
			);
			await pulling.promise;
			controller.abort();
			await cancelled.promise;
			await responsePromise;
		} finally {
			await app.close();
			await storage.close();
		}
	});

	it("drains blocked federated authentication without starting command execution", async () => {
		const storage = new SqliteStorage(":memory:");
		const verification = deferred();
		const verifierStarted = deferred();
		const provider = new FederatedIdentityProvider(
			{
				async verify() {
					verifierStarted.resolve();
					await verification.promise;
					return { type: "verified", identity: { issuer: "https://issuer.example", subject: "member" } };
				},
			},
			{
				async findPrincipal() {
					return "federated-owner";
				},
			},
		);
		const originalTransaction = storage.transaction.bind(storage);
		let transactionCalls = 0;
		storage.transaction = <T>(operation: (transaction: Storage) => Promise<T>) => {
			transactionCalls++;
			return originalTransaction(operation);
		};
		const app = createServerApp(storage, { federatedProviders: { api: [provider] } });
		try {
			const responsePromise = app.fetch(
				new Request("http://localhost/api/commands", {
					method: "POST",
					headers: { authorization: "Bearer external-token", "content-type": "application/json" },
					body: JSON.stringify({ type: "campaign.list" }),
				}),
			);
			await verifierStarted.promise;
			let closeResolved = false;
			const closing = app.close().then(() => {
				closeResolved = true;
			});
			await Promise.resolve();
			assert.equal(closeResolved, false);
			verification.resolve();
			const response = await responsePromise;
			await closing;
			assert.equal(response.status, 500);
			assert.equal(transactionCalls, 0);
		} finally {
			await app.close();
			await storage.close();
		}
	});

	it("waits for an already-running command transaction before app shutdown completes", async () => {
		const storage = new SqliteStorage(":memory:");
		const credential = await new LocalCredentialProvider(storage).issue("transaction-owner");
		const transactionStarted = deferred();
		const releaseTransaction = deferred();
		const originalTransaction = storage.transaction.bind(storage);
		storage.transaction = <T>(operation: (transaction: Storage) => Promise<T>) =>
			originalTransaction(async (transaction) => {
				transactionStarted.resolve();
				await releaseTransaction.promise;
				return operation(transaction);
			});
		const app = createServerApp(storage);
		try {
			const responsePromise = app.fetch(
				new Request("http://localhost/api/commands", {
					method: "POST",
					headers: { authorization: `Bearer ${credential.credential}`, "content-type": "application/json" },
					body: JSON.stringify({
						version: PROTOCOL_VERSION,
						command: { type: "campaign.create", name: "Drain test", system: "5e" },
						idempotencyKey: "drain-create",
					}),
				}),
			);
			await transactionStarted.promise;
			let closeResolved = false;
			const closing = app.close().then(() => {
				closeResolved = true;
			});
			await Promise.resolve();
			assert.equal(closeResolved, false);
			releaseTransaction.resolve();
			const response = await responsePromise;
			await closing;
			assert.equal(response.status, 200);
		} finally {
			releaseTransaction.resolve();
			await app.close();
			await storage.close();
		}
	});
	it("aborts active work on close and drains authentication and transactions", async () => {
		const admission = createRequestAdmission(1);
		const requestController = new AbortController();
		const scope = admission.admit(new Request("http://localhost", { signal: requestController.signal }))!;
		const authentication = deferred();
		const trackedAuthentication = scope.track(authentication.promise);
		const closing = admission.close();
		assert.equal(scope.signal.aborted, true);
		assert.equal(admission.activeCount, 1);
		authentication.resolve();
		await trackedAuthentication;
		const transaction = deferred();
		const trackedTransaction = scope.track(transaction.promise);
		scope.markDispatchDone();
		scope.markDeliveryDone();
		let closeResolved = false;
		void closing.then(() => {
			closeResolved = true;
		});
		await Promise.resolve();
		assert.equal(closeResolved, false);
		transaction.resolve();
		await trackedTransaction;
		await closing;
		assert.equal(admission.activeCount, 0);
	});

	it("keeps buffered responses admitted until dispatch and delivery both finish", async () => {
		const admission = createRequestAdmission(1);
		const scope = admission.admit(new Request("http://localhost"))!;
		scope.markDeliveryDone();
		assert.equal(admission.admit(new Request("http://localhost/blocked")), undefined);
		scope.markDispatchDone();
		await scope.finished;
		const next = admission.admit(new Request("http://localhost/next"))!;
		next.markDispatchDone();
		next.markDeliveryDone();
		await next.finished;
		await admission.close();
	});
});
