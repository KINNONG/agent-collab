import fs from 'node:fs';
import { writeTextAtomic } from './paths.mjs';

export const RULES_START_MARKER = '<!-- agent-collab:rules:start -->';
export const RULES_END_MARKER = '<!-- agent-collab:rules:end -->';

function seatLabel(cfg, sceneId) {
  const id = cfg?.sceneDefaults?.[sceneId];
  if (!id) return null;
  const seat = (cfg?.seats || []).find((s) => s.id === id && s.enabled !== false);
  if (!seat) return null;
  const role = seat.roleTitle ? `（${seat.roleTitle}）` : '';
  return { id: seat.id, name: seat.name, display: `${seat.name}${role}` };
}

/**
 * Generate a personalized, concise team playbook snippet for AGENTS.md / CLAUDE.md / Cursor Rules
 * based on the user's actual configured seats and industry template.
 */
export function generateTeamRules(cfg = {}, options = {}) {
  const userName = cfg?.host?.userName || '我';
  const hostName = cfg?.host?.name || '当前主控 AI';
  const maxRounds = cfg?.limits?.maxReviewRounds || 2;
  const seats = (cfg?.seats || []).filter((s) => s.enabled !== false);

  const planSeat = seatLabel(cfg, 'plan');
  const adviseSeat = seatLabel(cfg, 'advise');
  const copySeat = seatLabel(cfg, 'copy');
  const reviewSeat = seatLabel(cfg, 'review');
  const delegateSeat = seatLabel(cfg, 'delegate');
  const askSeat = seatLabel(cfg, 'ask');

  const lines = [
    RULES_START_MARKER,
    `## Agent Collab 多 AI 团队协同规则（面向 ${userName}）`,
    '',
    `当前总导演（主控）：**${hostName}**。你的职责是理解目标、控节奏、核实事实并做最终汇报；外部席位是你的专业同事，不是替代你思考的传话筒。`,
    '',
    '### 1. 防变慢铁律：80% 单兵直干，仅关键节点拉群',
    '- **默认单兵直接做完**：日常问答、百行内小改、改几个字、样式微调、常规修 Bug 与快速原型，由主控直接完成并自测交付，**不要小题大做拉多 AI 开会**（省时间也省 Token）。',
    '- **只在以下关键节点自动或按需召唤同事**（调用 `agent-collab run <席位> --scene <场景>`）：',
  ];

  if (planSeat) {
    lines.push(
      `  - **大方案 / 架构 / 大方向选型（真·双盲）**：主控自己出方案的同时，调用 \`agent-collab run ${planSeat.id} --scene plan --blind\` 让 **${planSeat.display}** 独立出第二方案（**只传 ${userName} 原话与客观背景，严禁透传主控草稿与倾向**）；核实事实后按「两份一致的 / 采纳对方的 / 未采纳及理由 / 请 ${userName} 拍板的分歧」四段汇报。`
    );
  }
  if (adviseSeat) {
    lines.push(
      `  - **已有草稿怕有盲区（顾问查证）**：动手前可调用 \`agent-collab run ${adviseSeat.id} --scene advise\` 请 **${adviseSeat.display}** 核实前提与找 Top 3 翻车点。`
    );
  }
  if (copySeat) {
    lines.push(
      `  - **页面文案 / 交互 / 标题脚本把关**：产出新页面、按钮文案、空状态提示或对外文章/脚本后（仅改几个字不触发），调用 \`agent-collab run ${copySeat.id} --scene copy\` 让 **${copySeat.display}** 砍啰嗦、去技术黑话并统一口径。`
    );
  }
  if (delegateSeat) {
    lines.push(
      `  - **独立重活外包（写权限隔离）**：接口与验收标准已定清的独立模块，可调用 \`agent-collab run ${delegateSeat.id} --scene delegate\` 派给 **${delegateSeat.display}**；收回后主控必须读 diff、亲跑测试并检查同类位置是否改全。`
    );
  }
  if (reviewSeat) {
    lines.push(
      `  - **交付前独立审查（${maxRounds} 轮硬熔断）**：完成大块核心功能、涉及资金/权限/外发消息或合并主干前，调用 \`agent-collab run ${reviewSeat.id} --scene review\` 让 **${reviewSeat.display}** 按高/中/低分级找硬伤；最多审 **${maxRounds} 轮**，第 ${maxRounds} 轮仍有高风险分歧立即停手交 ${userName} 拍板。`
    );
  }
  if (askSeat) {
    lines.push(
      `  - **卡壳借脑子**：思路受阻时随口调用 \`agent-collab run ${askSeat.id} --scene ask\` 听 **${askSeat.display}** 给第二视角。`
    );
  }

  if (!seats.length) {
    lines.push('  - （当前尚未初始化席位，请先运行 `agent-collab init` 完成班底配置后再重新生成本段规则。）');
  }

  lines.push(
    '',
    '### 2. 核实底线与群聊板同步',
    '- **线索不是圣旨**：任何外部席位提出的质疑、方案或数据，主控都必须回到真实代码、文件或实测中核实后再采纳，绝不因为对方语气自信就盲信。',
    '- **里程碑同步群聊板**：产出双盲方案汇总或用户拍板后，调用 `agent-collab post --kind summary|decision --text "..."` 同步进群聊板，方便随时导出 2× 长图复盘。',
    '- **错误升级阶梯**：同一类问题被用户纠正或审查退回后，优先写成自动化测试或校验脚本硬拦住，其次改代码结构让错写法写不出来，最后才补成文字规则。',
    RULES_END_MARKER
  );

  if (options.format === 'cursor') {
    return [
      '---',
      'description: Agent Collab multi-AI team collaboration rules',
      'alwaysApply: true',
      '---',
      '',
      ...lines,
      '',
    ].join('\n');
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Idempotently upsert the generated rules block into an existing AGENTS.md / CLAUDE.md
 * without overwriting or clobbering any of the user's own rules outside the markers.
 */
export function upsertRulesIntoFile(filePath, rulesBlock) {
  let existing = '';
  if (fs.existsSync(filePath)) {
    existing = fs.readFileSync(filePath, 'utf8');
  }
  const startIdx = existing.indexOf(RULES_START_MARKER);
  const endIdx = existing.indexOf(RULES_END_MARKER);
  let next;
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx).replace(/\s+$/, '');
    const after = existing.slice(endIdx + RULES_END_MARKER.length).replace(/^\s+/, '');
    next = [before, rulesBlock.trim(), after].filter(Boolean).join('\n\n') + '\n';
  } else if (existing.trim()) {
    next = `${existing.replace(/\s+$/, '')}\n\n${rulesBlock.trim()}\n`;
  } else {
    next = `${rulesBlock.trim()}\n`;
  }
  writeTextAtomic(filePath, next);
  return { filePath, updatedExistingBlock: startIdx !== -1 && endIdx !== -1 };
}
