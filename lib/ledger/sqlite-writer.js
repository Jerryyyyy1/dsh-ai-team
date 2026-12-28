import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { GENESIS_HASH, LedgerError, verifyChain } from './events.js';
import { LedgerWriter } from './writer.js';

export const COLLABORATION_DB = 'collaboration.sqlite';

/** Store the same event envelopes transactionally for a shared project. */
export class SqliteLedgerWriter extends LedgerWriter {
	open() {
		if (this.opened) return this._openResult;
		this._resetForOpen();
		this._fs.mkdirSync(this.dir, { recursive: true });
		const repairs = [];
		this._acquireLock(repairs);
		try {
			this.database = new DatabaseSync(join(this.dir, COLLABORATION_DB));
			this.database.exec(`
				PRAGMA journal_mode = WAL;
				PRAGMA synchronous = FULL;
				PRAGMA busy_timeout = 5000;
				CREATE TABLE IF NOT EXISTS team_events (
					seq INTEGER PRIMARY KEY,
					body TEXT NOT NULL
				) STRICT;
			`);
			const events = this.readAll();
			this._hashes = new Map(events.map(event => [event.seq, event.hash]));
			this._ids = new Set(events.map(event => event.id));
			const last = events.at(-1);
			this._head = last ? { seq: last.seq, hash: last.hash } : { seq: 0, hash: GENESIS_HASH };
			this._eventCount = events.length;
			this._opened = true;
			this._openResult = { projectId: this.projectId, segments: [], eventCount: events.length, head: this.head, repairs };
			return this._openResult;
		} catch (error) {
			this.close();
			throw error;
		}
	}

	_appendBatch(drafts) {
		const plans = this._planBatch(drafts);
		const insert = this.database.prepare('INSERT INTO team_events (seq, body) VALUES (?, ?)');
		this.database.exec('BEGIN IMMEDIATE');
		try {
			for (const { event, line } of plans) insert.run(event.seq, line.toString('utf8'));
			this.database.exec('COMMIT');
		} catch (error) {
			try { this.database.exec('ROLLBACK'); } catch { this._poisoned = 'SQLite rollback failed'; }
			throw error;
		}
		return this._commitPlans(plans);
	}

	readAll() {
		const rows = this.database.prepare('SELECT seq, body FROM team_events ORDER BY seq').all();
		const events = rows.map(row => {
			const event = JSON.parse(row.body);
			if (event.seq !== row.seq) throw new LedgerError('E_LEDGER_CORRUPT', 'SQLite sequence does not match the event envelope');
			return event;
		});
		const chain = verifyChain(events, { projectId: this.projectId });
		if (!chain.ok) throw new LedgerError(chain.code, chain.message, chain.details);
		return events;
	}

	repair() {
		return { repaired: false, eventCount: this.readAll().length };
	}

	close() {
		try { this.database?.close(); }
		finally {
			this.database = null;
			super.close();
		}
	}
}
