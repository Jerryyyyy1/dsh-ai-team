import { ids } from '../domain/ids.js';
import { CollaborationCenter, localCollaborationAddresses } from './collaboration.js';
import { CollaborationPeer } from './collaboration-peer.js';
import { collabFailure } from './collaboration-git.js';
import { probeGitWorkspace } from './git-status.js';
import { HUMAN_ID } from './project-runtime.js';
import { modelText } from './next-input.js';

// The model may summarize the user's words. Only explicit user input can set
// path restrictions, permissions, assignments and the actual acceptance gate.
export async function describeIssue(text, model, diag) {
	const body = text.trim();
	const fallback = { title:body.split('\n')[0].slice(0,200), body, assisted:false };
	if (!body || !model) return fallback;
	try {
		const { llm, selection } = model();
		if (!llm?.stream || !selection?.model || !selection.provider) return fallback;
		const signal = AbortSignal.timeout(12_000);
		const output = await modelText(llm, {
			provider:selection.provider, model:selection.model, signal, maxTokens:320, messages:[
				{role:'system',content:[{type:'text',text:'为协作看板整理用户原话。只输出 JSON {"title":"简短的动作和目标","verify":"一句具体的验收建议"}。沿用原语言，只用原文事实和数值，不添加需求、路径、命令或权限。'}]},
				{role:'user',content:[{type:'text',text:body.slice(0,4000)}]},
			],
		}, 0, 'collaboration');
		const { title, verify } = JSON.parse(output.replace(/^```(?:json)?\s*|\s*```$/g,''));
		if (typeof title === 'string' && title.trim() && title.length <= 80 && !/[\r\n]/.test(title) &&
			typeof verify === 'string' && verify.trim() && verify.length <= 300) {
			const heading = /[\u4e00-\u9fff]/.test(body) ? 'AI 验收建议' : 'AI verification tip';
			return {title:title.trim(), body:body+'\n\n'+heading+' · '+verify.trim(), assisted:true};
		}
	} catch (error) {
		diag?.append({ev:'collaboration.issue.model.fail',code:error.code || error.name});
	}
	return fallback;
}

export function collaborationRoutes({ current, runtimeFor, active, activateProject, issueModel, diag }) {
	const centers = new Map();
	let peer;
	let closing = false;
	let tail = Promise.resolve();
	const centerFor = runtime => {
		if (closing || runtime?.service.state.projects[runtime.id]?.status === 'archived') {
			throw collabFailure(410, '协作中心已关闭');
		}
		if (!runtime?.collaboration) throw collabFailure(409, '请打开一个协作项目');
		let center = centers.get(runtime.id);
		if (!center) {
			center = new CollaborationCenter(runtime, diag);
			centers.set(runtime.id, center);
		}
		return center;
	};
	const localPeer = () => peer ??= new CollaborationPeer({
		dataDir:active().dataDir, runtime:runtimeFor, activateProject, diag,
	});

	async function perform({ action, projectId, ...input }) {
		const runtime = projectId ? runtimeFor(projectId) : current();
		if (action?.startsWith('peer.')) {
			if (!runtime) throw collabFailure(404, '当前协作项目不存在');
			if (action === 'peer.inherit') throw collabFailure(404, '协作操作不存在');
			return localPeer().run(action.slice(5), { ...input, binding:runtime.id });
		}
		if (action === 'info') {
			const center = runtime?.collaboration ? centerFor(runtime) : null;
			const git = center ? runtime.service.gitWorkspaceFor(runtime.id) : null;
			return { projectId:runtime?.id, workspace:runtime?.service.state.projects[runtime.id]?.workspacePath || '',
				addresses:localCollaborationAddresses(), hosted:Boolean(center), center:center?.info(), ...(center?.snapshot() ?? {issues:[], people:[]}),
				head:(await git?.integrationReady())?.head };
		}
		if (action === 'create-center') {
			const workspacePath = runtime?.service.state.projects[runtime.id]?.workspacePath;
			const probe = await probeGitWorkspace(workspacePath);
			if (!probe.ready) throw collabFailure(409, probe.message);
			const existing = [...active().runtimes.values()].find(item => item.collaboration
				&& item.service.state.projects[item.id]?.status !== 'archived'
				&& item.service.state.projects[item.id]?.workspacePath === workspacePath);
			const local = runtime.service.state.projects[runtime.id];
			const host = existing ?? await activateProject(ids.project(), {
				name:String(input.name || `${local.name} · 协作`).slice(0,80), goal:local.goal, workspacePath,
				collaboration:true, pmoAuto:false,
			});
			if (!existing) await centerFor(host).dispatch('project.git.update', { integrationCheck:local.integrationCheck || 'git diff --cached --check' });
			const center = centerFor(host);
			await center.start(input.host, input.port);
			if (host.id !== runtime.id) await localPeer().run('inherit', { from:runtime.id, binding:host.id });
			return { projectId:host.id, center:center.info(), ...center.snapshot() };
		}
		const center = centerFor(runtime);
		switch (action) {
			case 'start': return center.start(input.host, input.port);
			case 'stop': await center.stopLan(); return center.info();
			case 'public.start': return center.startPublic(input.provisionProxy);
			case 'public.stop': await center.stopPublic(); return center.info();
			case 'invite': return center.invite();
			case 'approve': return center.approve(input);
			case 'revoke': return center.revoke(input.id);
			case 'issue': return center.exclusive(() => center.create(input, { kind:'human', memberId:HUMAN_ID }));
			case 'return': return center.exclusive(() => center.returnIssue(input.taskId));
			case 'comment': return center.exclusive(() => center.dispatch('thread.post', { taskId:input.taskId, body:input.body }));
			case 'compare': return center.compare(input.taskId, input.commit, input.file);
			case 'review': return center.exclusive(() => center.review(input.taskId, input, { kind:'human', memberId:HUMAN_ID }));
			case 'merge': return center.exclusive(() => center.merge(input.taskId, input));
			case 'reopen': return center.exclusive(() => center.dispatch('task.reopen', {
				taskId:input.taskId, expectedRevision:center.task(input.taskId).revision, reason:input.reason,
			}));
			case 'release': return center.exclusive(() => center.release(input));
			default: throw collabFailure(404, '协作操作不存在');
		}
	}

	return {
		run(input) {
			if (input.action==='peer.issue' || input.action==='issue' && typeof input.description==='string') {
				const runtime = input.projectId ? runtimeFor(input.projectId) : current();
				const remote = input.action==='peer.issue';
				if (remote && (!runtime || !input.centerId)) throw collabFailure(409, '请先确认目标枢纽');
				if (remote && (typeof input.description!=='string' || !input.description.trim() || input.description.length>6000)) {
					throw collabFailure(400, '请填写问题描述，最多 6000 字');
				}
				const center = remote ? null : centerFor(runtime);
				const model = input.assist === true && issueModel ? () => issueModel(runtime.id) : null;
				return describeIssue(input.description,model,diag).then(async ({assisted,...draft}) => {
					if (closing) throw collabFailure(410, '协作中心已关闭');
					if (remote) {
						const issue = await localPeer().run('issue', { ...draft, parentId:input.parentId, scope:input.scope,
							binding:runtime.id, centerId:input.centerId });
						return {...issue,assisted};
					}
					if (centerFor(runtime) !== center) throw collabFailure(410, '协作中心已关闭');
					const issue = await center.exclusive(() => center.create({...draft, parentId:input.parentId, scope:input.scope},
						{kind:'human',memberId:HUMAN_ID}));
					return {...issue,assisted};
				});
			}
			const result = tail.then(() => {
				if (closing) throw collabFailure(410, '协作中心已关闭');
				return perform(input);
			});
			tail = result.catch(() => {});
			return result;
		},
		async submitFromTeam(projectId, summary) {
			const connection = localPeer();
			const state = await connection.load();
			const job = state.jobs[projectId];
			if (!job) throw collabFailure(409, '当前项目没有已认领的异地问题');
			return connection.run('submit', { taskId:job.taskId, centerId:job.centerId, localProjectId:projectId, summary });
		},
		async closeProject(id) {
			const center = centers.get(id);
			if (!center) return;
			centers.delete(id);
			await center.stop();
		},
		async close() {
			closing = true;
			for (const center of centers.values()) center.publicStartup?.abort();
			await tail;
			await peer?.serial;
			await Promise.allSettled([...centers.values()].map(center => center.stop()));
			centers.clear();
		},
	};
}
