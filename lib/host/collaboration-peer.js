import { createHash, randomBytes, verify } from 'node:crypto';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { hostname } from 'node:os';
import { GitWorkspaceManager } from './git-workspace.js';
import { collabFailure, exportCommit, importCommit, isCommit, MAX_BUNDLE_BYTES } from './collaboration-git.js';
import { fetchPublicAddress, fingerprint, identityMessage, isPublicAddress, publicTransport } from './collaboration-public.js';
import { HUMAN_ID } from './project-runtime.js';

function endpoint(address, legacy = false) {
	const url = URL.parse(String(address ?? '').trim());
	const lan = url?.protocol === 'http:' && isIP(url.hostname) === 4
		&& /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|169\.254\.)/.test(url.hostname);
	if (!url || !lan && !isPublicAddress(url) || url.username || url.password || url.pathname !== '/' || url.search || url.hash && !legacy) {
		throw collabFailure(400, '请输入局域网 HTTP 地址或 Cloudflare 的 trycloudflare.com HTTPS 地址');
	}
	return url;
}

async function request(address, route, { credential, method, body, binary = false, send, timeout = 60_000 } = {}) {
	const options = {
		method,
		body: Buffer.isBuffer(body) || body === undefined ? body : JSON.stringify(body),
		headers: {
			...(credential ? { authorization:`Bearer ${credential}` } : {}),
			...(body !== undefined ? { 'content-type':Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json' } : {}),
		},
		redirect: 'error',
		signal: AbortSignal.timeout(timeout),
	};
	let response;
	const target = new URL(route, address);
	try { response = await (send ? send(route, options) : (isPublicAddress(target) ? fetchPublicAddress : fetch)(target, options)); }
	catch (cause) { throw Object.assign(collabFailure(503, '未能连接协作中心，请检查网络或向发起人获取新地址'), { cause }); }
	if (!response.ok) {
		const result = await response.json().catch(() => null);
		throw collabFailure(response.status, result?.error?.message ?? `协作中心返回 ${response.status}，请确认地址仍然有效`);
	}
	if (!binary) return response.json();
	const chunks = [];
	let size = 0;
	for await (const chunk of response.body) {
		size += chunk.byteLength;
		if (size > MAX_BUNDLE_BYTES) throw collabFailure(413, '此 Git 基线包超过 32 MiB');
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

async function identify(address) {
	const nonce = randomBytes(32).toString('hex');
	const identity = await request(address, `/v1/identity?nonce=${nonce}`, { timeout:6000 });
	const config = identity?.ohttp;
	const encrypted = typeof config === 'string' && /^[a-zA-Z0-9_-]{1,150}$/.test(config);
	if (!/^prj_[A-Za-z0-9_]+$/.test(identity?.id) || encrypted !== isPublicAddress(new URL(address))) {
		throw collabFailure(409, '无法验证协作中心身份或公网加密能力');
	}
	const valid = () => verify(null, Buffer.from(identityMessage(identity.id, nonce, encrypted ? config : null)),
		identity.key, Buffer.from(identity.proof, 'base64'));
	let trusted = false;
	try { trusted = valid(); } catch { /* malformed identity */ }
	if (!trusted) throw collabFailure(409, '无法验证协作中心身份');
	return identity;
}

function remoteCall(center, identity) {
	const send = identity.ohttp ? publicTransport(center.address, identity.ohttp) : undefined;
	return (path, options) => request(center.address, path, { ...options, credential:center.credential, send });
}

export class CollaborationPeer {
	constructor({ dataDir, runtime, activateProject, diag }) {
		this.dataDir = dataDir;
		this.file = join(dataDir, 'collaboration-peer.json');
		this.runtime = runtime;
		this.activateProject = activateProject;
		this.diag = diag;
		this.serial = Promise.resolve();
	}

	run(action, input) {
		const execute = () => this.perform(action, input);
		const operation = this.serial.then(execute);
		this.serial = operation.catch(() => {});
		return operation;
	}

	async load() {
		try { return JSON.parse(await readFile(this.file, 'utf8')); }
		catch (error) { if (error.code === 'ENOENT') return { centers:{}, jobs:{} }; throw error; }
	}

	async save(state) {
		await writeFile(`${this.file}.tmp`, JSON.stringify(state), { mode:0o600 });
		await rename(`${this.file}.tmp`, this.file);
	}

	async perform(action, input = {}) {
		const state = await this.load();
		const { binding } = input;
		// A job can be submitted only to its original hub. Browsing another hub
		// must never retarget that job, or change the destination of other projects.
		const bound = id => state.byProject?.[id] ?? state.jobs[id]?.centerId;
		if (action === 'inherit') {
			const id = bound(input.from);
			if (id && !bound(binding)) {
				(state.byProject ??= {})[binding] = id;
				await this.save(state);
			}
			return;
		}
		// Old profiles stored a device-wide destination. Browsing a new project
		// must never silently connect it to that hub.
		const legacy = binding && !bound(binding) && state.selected && !Object.values(state.byProject ?? {}).includes(state.selected)
			? state.centers[state.selected] : null;
		if (action === 'connection' && legacy) {
			return { connected:false, saved:{centerId:state.selected, address:legacy.address} };
		}
		if (action === 'join') {
			const url = endpoint(input.address ?? input.invite, !input.address);
			const supplied = String(input.code ?? new URLSearchParams(url.hash.slice(1)).get('invite') ?? '').trim();
			const [code, keyFingerprint] = supplied.split('.');
			if (!/^[a-f0-9]{12}$/.test(code)) throw collabFailure(400, '请输入发起人提供的邀请码');
			const identity = await identify(url.origin);
			const existing = state.centers[identity.id];
			if (existing && existing.key !== identity.key) throw collabFailure(409, '中心身份发生变化，原授权未发送');
			if ((keyFingerprint || identity.ohttp && !existing) && keyFingerprint !== fingerprint(identity.key)) {
				throw collabFailure(409, '邀请码与此中心的身份不符，未发送邀请码');
			}
			let credential = existing?.credential;
			if (credential) {
				try { await remoteCall({ address:url.origin, credential }, identity)('/v1/device'); }
				catch (error) { if (error.status === 401) credential = undefined; else throw error; }
			}
			const center = { address:url.origin, key:identity.key, credential:credential ?? randomBytes(32).toString('hex') };
			if (!credential) {
				await remoteCall(center, identity)('/v1/join', {
					method:'POST', body:{ code, name:String(input.name || hostname()).slice(0,80), credential:center.credential },
				});
			}
			state.centers[identity.id] = center;
			if (binding) (state.byProject ??= {})[binding] = identity.id;
			else state.selected = identity.id;
			await this.save(state);
			return this.status(state, center, identity, identity.id);
		}
		const restore = legacy && action==='address' && input.centerId === state.selected;
		const centerId = restore ? state.selected : binding ? bound(binding) : input.centerId ?? state.selected;
		if (input.centerId && input.centerId !== centerId) throw collabFailure(409, '目标枢纽已改变，请刷新后重试');
		const center = state.centers[centerId];
		if (action === 'connection') return center ? { connected:true, centerId, address:center.address } : { connected:false };
		if (action === 'status' || action === 'list') return center ? this.status(state, center, undefined, centerId) : { connected:false };
		if (!center) throw collabFailure(409, '请先加入一个协作中心');
		if (action === 'address') {
			const address = endpoint(input.address).origin;
			const updated = { ...center, address };
			const identity = await this.checkIdentity(updated, centerId);
			const status = await this.status(state, updated, identity, centerId);
			state.centers[centerId] = updated;
			if (restore) (state.byProject ??= {})[binding] = centerId;
			await this.save(state);
			return status;
		}
		const call = remoteCall(center, await this.checkIdentity(center, centerId));
		if (action === 'issue') {
			const { title, body, scope, parentId } = input;
			const task = await call('/v1/issues', { method:'POST', body:{ title, body, scope, parentId } });
			this.diag?.append({ ev:'collaboration.peer.issue', projectId:binding, taskId:task.id });
			return task;
		}
		if (action === 'propose') {
			const task = await call('/v1/pulls', { method:'POST', body:{ title:input.title, body:input.body } });
			return this.prepareClaim(state, task, centerId, call);
		}
		const id = String(input.taskId ?? '');
		if (!/^tsk_[A-Za-z0-9]+$/.test(id)) throw collabFailure(400, '问题编号无效');
		const route = `/v1/issues/${id}`;
		if (action === 'claim') {
			const task = await call(`${route}/claim`, { method:'POST' });
			return this.prepareClaim(state, task, centerId, call);
		}
		if (action === 'submit') {
			const current = await call(route);
			const [projectId, job] = Object.entries(state.jobs).find(([id, row]) =>
				row.centerId === centerId && row.taskId === current.id && row.attemptId === current.attemptId
				&& (!input.localProjectId || input.localProjectId === id)) ?? [];
			if (!job) throw collabFailure(409, '本机团队还没有认领当前轮任务');
			const runtime = this.runtime(projectId);
			const git = runtime?.service.gitWorkspaceFor(projectId);
			const local = runtime?.service.state;
			if (!git || !Object.values(local.tasks).some(task => task.status === 'done' && task.gitAttempt?.state === 'integrated')) {
				throw collabFailure(409, '请先让本机团队完成验收和交付');
			}
			if (Object.values(local.tasks).some(task => !task.tombstone && !['done','cancelled','deleted'].includes(task.status))) {
				throw collabFailure(409, '本机团队还有未验收的任务');
			}
			const { head } = await git.ensureIntegration();
			if (head === job.base) throw collabFailure(409, '本机团队尚未交付 Git 改动');
			const summary = String(input.summary || Object.values(local.tasks).filter(task => task.status === 'done')
				.map(task => task.summary || task.title).join('；')).slice(0, 300);
			const bytes = await exportCommit(git, head, job.base);
			const issue = await call(`${route}/submit?attempt=${job.attemptId}&commit=${head}&summary=${encodeURIComponent(summary)}`, { method:'POST', body:bytes });
			this.diag?.append({ ev:'collaboration.peer.submitted', projectId, taskId:id, commit:head });
			return { projectId, issue };
		}
		if (action === 'review') {
			return call(`${route}/review`, { method:'POST', body:{ commit:input.commit, decision:input.decision, note:input.note } });
		}
		if (action === 'compare') {
			const params = new URLSearchParams({commit:input.commit});
			if (input.file != null) params.set('file',input.file);
			return call(`${route}/compare?${params}`);
		}
		if (action === 'comments') return call(`${route}/comments`);
		if (action === 'comment') return call(`${route}/comments`, { method:'POST', body:{ body:input.body } });
		if (action === 'return') return call(`${route}/return`, { method:'POST' });
		throw collabFailure(404, '协作操作不存在');
	}

	async checkIdentity(center, id) {
		const actual = await identify(center.address);
		if (actual.id !== id || actual.key !== center.key) throw collabFailure(409, '新地址并非原任务中心，原授权未发送');
		return actual;
	}

	async prepareClaim(state, task, centerId, call) {
		const projectId = `prj_peer_${createHash('sha256').update(`${centerId}/${task.id}/${task.attemptId}`).digest('hex').slice(0, 24)}`;
		await this.prepare(state, { task, projectId, job:state.jobs[projectId], centerId, call, route:`/v1/issues/${task.id}` });
		return { projectId, issue:task };
	}

	async status(state, center = state.centers[state.selected], identity, centerId = state.selected) {
		if (!center) return { connected:false };
		const call = remoteCall(center, identity ?? await this.checkIdentity(center, centerId));
		const device = await call('/v1/device');
		const data = device.approved ? await call('/v1/issues') : { issues:[] };
		const jobs = Object.entries(state.jobs).filter(([, job]) => job.centerId === centerId)
			.map(([projectId, job]) => ({ projectId, taskId:job.taskId, attemptId:job.attemptId }));
		return { connected:true, centerId, address:center.address, ...device, ...data, jobs };
	}

	async prepare(state, { task, projectId, job, centerId, call, route }) {
		if (!isCommit(task.base)) throw collabFailure(409, '中心尚未提供任务基线');
		const workspacePath = join(this.dataDir, 'collaboration-workspaces', projectId);
		if (!job) {
			state.jobs[projectId] = { centerId, taskId:task.id, attemptId:task.attemptId, base:task.base, revision:0 };
			await this.save(state);
		} else if (job.base !== task.base) {
			throw collabFailure(409, '该任务已改用新基线，请保留旧交付并重新准备工作区');
		}
		if (!this.runtime(projectId)) {
			await mkdir(workspacePath, { recursive:true });
			const git = new GitWorkspaceManager({ workspacePath, dataDir:join(this.dataDir, 'projects', projectId), projectId });
			const entries = await readdir(workspacePath);
			if (!entries.includes('.git')) {
				if (entries.length) throw collabFailure(409, '本机任务目录已有文件，请保留原文件后重新准备独立工作区');
				await git.run(workspacePath, ['init', '-q', '--initial-branch=main']);
			}
			if (!await git.currentHead().catch(() => null)) {
				const bytes = await call(`${route}/bundle`, { binary:true });
				await importCommit(git, bytes, task.base, commit => git.run(workspacePath, ['reset', '--hard', commit]));
			}
			try { await git.run(workspacePath, ['merge-base', '--is-ancestor', task.base, 'HEAD']); }
			catch { throw collabFailure(409, '本机 Git 工作区和问题基线不一致'); }
		}
		const runtime = await this.activateProject(projectId, { name:`#${task.number} ${task.title}`.slice(0,80),
			goal:task.title, workspacePath, pmoAuto:true });
		const dispatch = (type, payload, correlationId) => runtime.service.dispatch({
			type, payload, actor:{ kind:'human', memberId:HUMAN_ID }, projectId, correlationId,
		});
		if (!runtime.service.state.projects[projectId].integrationCheck) {
			await dispatch('project.git.update', { integrationCheck:'git diff --cached --check' });
		}
		if (state.jobs[projectId].revision < task.revision) {
			const correlationId = `quick-collaboration-${task.id}-${task.revision}`;
			const text = [
				`请交给本机团队完成协作中心问题 #${task.number}「${task.title}」，并完成本机独立验收和 Git 合入。`,
				task.body,
				task.reviewNote ? `上一轮评审退回意见：${task.reviewNote}` : '',
				task.scope?.length ? `只修改这些文件或目录：${task.scope.join('、')}。` : '',
				...(task.checklist ?? []),
				'所有本机任务验收并合入后，请调用 wenyuan_submit_pr 交付到原协作中心。不要自行批准或合并中心的 PR。',
			].filter(Boolean).join('\n');
			await dispatch('stream.post', { body:text, taskIds:[] }, correlationId);
			state.jobs[projectId].revision = task.revision;
			await this.save(state);
		}
		this.diag?.append({ ev:'collaboration.peer.claimed', projectId, taskId:task.id, base:task.base });
	}
}
