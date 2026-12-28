import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const MAX_BUNDLE_BYTES = 32 * 1024 * 1024;
export const isCommit = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
export const collabFailure = (status, message) => Object.assign(new Error(message), { status });

async function withBundlePath(git, use) {
	const parent = join(git.dataDir, 'git');
	await mkdir(parent, { recursive: true });
	const dir = await mkdtemp(join(parent, 'bundle-'));
	try { return await use(join(dir, 'transfer.bundle')); }
	finally { await rm(dir, { recursive: true, force: true }); }
}

export async function exportCommit(git, commit, base) {
	if (!isCommit(commit) || (base && !isCommit(base))) throw collabFailure(400, '提交号无效');
	return withBundlePath(git, async file => {
		const ref = `refs/dsh-ai-team/transfer/${randomUUID()}`;
		await git.run(git.workspacePath, ['update-ref', ref, commit]);
		try {
			await git.run(git.workspacePath, ['bundle', 'create', file, ref, ...(base ? [`^${base}`] : [])]);
			if ((await stat(file)).size > MAX_BUNDLE_BYTES) throw collabFailure(413, '此 Git 交付包超过 32 MiB');
			return await readFile(file);
		} finally {
			await git.run(git.workspacePath, ['update-ref', '-d', ref]);
		}
	});
}

export async function importCommit(git, bytes, commit, use) {
	if (!isCommit(commit) || !Buffer.isBuffer(bytes) || bytes.length > MAX_BUNDLE_BYTES) {
		throw collabFailure(400, '无效的 Git 交付包');
	}
	return withBundlePath(git, async file => {
		await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
		const { stdout } = await git.run(git.workspacePath, ['bundle', 'list-heads', file]);
		const match = /^(\S+) (refs\/dsh-ai-team\/transfer\/[a-f0-9-]+|refs\/heads\/[A-Za-z0-9._/-]+)$/.exec(String(stdout).trim());
		if (!match || match[1] !== commit) throw collabFailure(400, '交付包必须只包含指定的提交分支');
		const [, , source] = match;
		const ref = `refs/dsh-ai-team/incoming/${randomUUID()}`;
		try {
			await git.run(git.workspacePath, ['-c', 'fetch.fsckObjects=true', 'fetch',
				'--no-write-fetch-head', '--no-tags', '--no-recurse-submodules', file, `${source}:${ref}`]);
			return await use(commit);
		} finally {
			await git.run(git.workspacePath, ['update-ref', '-d', ref]);
		}
	});
}

export async function verifyDelivery(git, { base, commit, writeScopes }) {
	if (base === commit) throw collabFailure(409, '这次交付没有代码改动');
	try { await git.run(git.workspacePath, ['merge-base', '--is-ancestor', base, commit]); }
	catch { throw collabFailure(409, '交付提交必须从认领时的 Git 基线派生'); }
	const { stdout } = await git.run(git.workspacePath, ['diff', '--name-only', '--no-renames', '-z', base, commit, '--']);
	const files = String(stdout).split('\0').filter(Boolean);
	if (!files.length) throw collabFailure(409, '这次交付与认领基线的文件内容相同');
	const outside = writeScopes?.length ? files.find(file =>
		!writeScopes.some(scope => file === scope || file.startsWith(`${scope}/`))) : null;
	if (outside) throw collabFailure(409, `修改超出这张卡的工作范围：${outside}`);
}
