/**
 * 天工（TianGong）多 Agent 编队占位视图（Wave 2 轻量可运行版）
 * - 严格实现冻结导出签名 mountSessionFleetView，供 Wave 3 替换为完整拓扑与泳道编队视图
 * - 复用 src/ui/session-views.css 中的 .tg-fleet-* 与 .tg-ctx-* 原生极简样式
 * - 全链路纯 DOM 构建（createElement / createElementNS / textContent），零动态 HTML 注入，零 emoji
 */

import type {
  FleetMemberNode,
  InsightsFleetResponse,
  InsightsHostCaller,
  LiveConversationSummary,
  PreviewDrawerRequest,
  SessionTabBadgeState
} from './insights-types';

export interface SessionFleetViewOptions {
  callHost: InsightsHostCaller;
  conversationId: string;
  onOpenPreview?: (req: PreviewDrawerRequest) => void;
  onNavigateConversation?: (conversationId: string) => void;
  onBadgeUpdate?: (badge: Partial<SessionTabBadgeState>) => void;
}

export interface SessionFleetViewHandle {
  refresh: (opts?: { forceRefresh?: boolean }) => Promise<void>;
  setConversation: (conversationId: string) => void;
  notifyLiveUpdate?: (live: LiveConversationSummary | null) => void;
  unmount: () => void;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function clearNode(el: HTMLElement): void {
  if (typeof el.replaceChildren === 'function') {
    el.replaceChildren();
    return;
  }
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function makeEl(doc: Document, tag: string, className?: string, text?: string): HTMLElement {
  const el = doc.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function makeRefreshIcon(doc: Document): SVGElement | HTMLElement {
  const createSvg = typeof doc.createElementNS === 'function'
    ? (t: string) => doc.createElementNS(SVG_NS, t)
    : (t: string) => doc.createElement(t);
  const svg = createSvg('svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const p1 = createSvg('path');
  p1.setAttribute('d', 'M13.2 8A5.2 5.2 0 1 1 11.7 4.3');
  const p2 = createSvg('path');
  p2.setAttribute('d', 'M13.5 2.5V5.5H10.5');
  svg.appendChild(p1);
  svg.appendChild(p2);
  return svg;
}

function roleInfo(kind: FleetMemberNode['kind']): { label: string; cls: string } {
  if (kind === 'root') return { label: '主会话', cls: 'is-root' };
  if (kind === 'swarm_worker') return { label: 'Swarm', cls: 'is-worker' };
  if (kind === 'monitor') return { label: 'Monitor', cls: 'is-monitor' };
  return { label: '子代理', cls: 'is-subagent' };
}

export function mountSessionFleetView(
  container: HTMLElement,
  options: SessionFleetViewOptions
): SessionFleetViewHandle {
  const doc = container.ownerDocument || document;
  let currentConvId = String(options.conversationId || '').trim();
  let unmounted = false;
  let loading = false;
  let errorText = '';
  let data: InsightsFleetResponse | null = null;
  let liveSummary: LiveConversationSummary | null = null;
  let requestSeq = 0;

  const root = makeEl(doc, 'div', 'tg-fleet-shell');
  container.appendChild(root);

  function render(): void {
    if (unmounted) return;
    clearNode(root);

    const toolbar = makeEl(doc, 'div', 'tg-fleet-toolbar');
    const titleWrap = makeEl(doc, 'div', 'tg-ctx-title-wrap');
    titleWrap.appendChild(makeEl(doc, 'h2', 'tg-ctx-title', 'Agent 编队视图'));
    titleWrap.appendChild(
      makeEl(
        doc,
        'div',
        'tg-fleet-card-meta tg-ctx-mono',
        currentConvId ? '锚点会话：' + currentConvId : '未定位会话'
      )
    );

    const actions = makeEl(doc, 'div', 'tg-ctx-actions');
    if (liveSummary && liveSummary.isRunning) {
      const livePill = makeEl(doc, 'span', 'tg-fleet-badge is-running');
      livePill.appendChild(makeEl(doc, 'span', 'tg-fleet-pulse'));
      livePill.appendChild(makeEl(doc, 'span', '', '运行中'));
      actions.appendChild(livePill);
    }
    const refreshBtn = makeEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm') as HTMLButtonElement;
    refreshBtn.type = 'button';
    refreshBtn.disabled = loading || !currentConvId;
    const iconWrap = makeEl(doc, 'span', 'tg-ctx-icon');
    iconWrap.appendChild(makeRefreshIcon(doc));
    refreshBtn.appendChild(iconWrap);
    refreshBtn.appendChild(makeEl(doc, 'span', '', loading ? '刷新中' : '刷新'));
    refreshBtn.addEventListener('click', () => {
      void refresh({ forceRefresh: true });
    });
    actions.appendChild(refreshBtn);

    toolbar.appendChild(titleWrap);
    toolbar.appendChild(actions);
    root.appendChild(toolbar);

    if (loading && !data) {
      root.appendChild(makeEl(doc, 'div', 'tg-fleet-loading', '正在聚合当前会话家族成员与任务状态...'));
      return;
    }

    if (errorText && !data) {
      root.appendChild(makeEl(doc, 'div', 'tg-fleet-error', errorText));
      return;
    }

    if (!data || !data.found || !Array.isArray(data.members) || data.members.length === 0) {
      root.appendChild(
        makeEl(
          doc,
          'div',
          'tg-fleet-empty',
          '当前会话暂无家族成员记录（完整拓扑与泳道编队视图将在后续版本完善）。'
        )
      );
      return;
    }

    const kpis = makeEl(doc, 'div', 'tg-fleet-kpis');
    const summaryItems: Array<[string, string]> = [
      ['家族成员', String(data.summary?.totalMembers ?? data.members.length)],
      ['运行中', String(data.summary?.runningCount ?? 0)],
      ['已完成 / 空闲', String(data.summary?.idleCount ?? 0)],
      ['总 Token', Number(data.summary?.totalTokens || 0).toLocaleString('en-US')]
    ];
    for (const [k, v] of summaryItems) {
      const kpi = makeEl(doc, 'div', 'tg-fleet-kpi');
      kpi.appendChild(makeEl(doc, 'span', 'tg-fleet-kpi-label', k));
      kpi.appendChild(makeEl(doc, 'span', 'tg-fleet-kpi-val', v));
      kpis.appendChild(kpi);
    }
    root.appendChild(kpis);

    const grid = makeEl(doc, 'div', 'tg-fleet-grid');
    for (const member of data.members) {
      const cardClasses = ['tg-fleet-card'];
      if (member.isSelf) cardClasses.push('is-self');
      if (member.isRunning) cardClasses.push('is-running');
      if (member.killed) cardClasses.push('is-killed');

      const card = makeEl(doc, 'div', cardClasses.join(' '));
      const cardHead = makeEl(doc, 'div', 'tg-fleet-card-head');
      const nameEl = makeEl(
        doc,
        'div',
        'tg-ctx-title',
        member.displayName || member.agentName || member.title || member.conversationId
      );
      const role = roleInfo(member.kind);
      const statusBadgeCls = member.isRunning
        ? 'tg-fleet-badge is-running'
        : (member.killed ? 'tg-fleet-badge is-killed' : 'tg-fleet-badge ' + role.cls);
      const statusBadge = makeEl(doc, 'span', statusBadgeCls);
      if (member.isRunning) {
        statusBadge.appendChild(makeEl(doc, 'span', 'tg-fleet-pulse'));
      }
      statusBadge.appendChild(
        makeEl(doc, 'span', '', member.isRunning ? '运行中' : (member.killed ? '已终止' : role.label))
      );

      cardHead.appendChild(nameEl);
      cardHead.appendChild(statusBadge);
      card.appendChild(cardHead);

      const metaRow = makeEl(doc, 'div', 'tg-fleet-card-meta');
      metaRow.appendChild(makeEl(doc, 'span', 'tg-fleet-badge ' + role.cls, role.label));
      metaRow.appendChild(makeEl(doc, 'span', '', member.modelLabel || member.model || '未知模型'));
      card.appendChild(metaRow);

      const statsRow = makeEl(doc, 'div', 'tg-fleet-card-stats');
      const fillStr = member.contextFillPct !== null && member.contextFillPct !== undefined
        ? member.contextFillPct.toFixed(1) + '%'
        : '-';
      statsRow.appendChild(makeEl(doc, 'div', '', '上下文水位：' + fillStr));
      statsRow.appendChild(makeEl(doc, 'div', '', '步骤数：' + String(member.stepsCount || 0)));
      card.appendChild(statsRow);

      if (!member.isSelf) {
        const cardActions = makeEl(doc, 'div', 'tg-ctx-actions');
        if (typeof options.onOpenPreview === 'function') {
          const previewBtn = makeEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm', '并排预览') as HTMLButtonElement;
          previewBtn.type = 'button';
          previewBtn.addEventListener('click', () => {
            options.onOpenPreview?.({
              kind: 'agent',
              title: member.displayName || member.agentName || member.title || member.conversationId,
              conversationId: currentConvId,
              targetConversationId: member.conversationId
            });
          });
          cardActions.appendChild(previewBtn);
        }
        if (typeof options.onNavigateConversation === 'function') {
          const jumpBtn = makeEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm tg-ctx-btn-primary', '进入会话') as HTMLButtonElement;
          jumpBtn.type = 'button';
          jumpBtn.addEventListener('click', () => {
            options.onNavigateConversation?.(member.conversationId);
          });
          cardActions.appendChild(jumpBtn);
        }
        if (cardActions.children.length > 0) {
          card.appendChild(cardActions);
        }
      }

      grid.appendChild(card);
    }
    root.appendChild(grid);

    root.appendChild(
      makeEl(
        doc,
        'div',
        'tg-fleet-empty',
        '轻量编队骨架视图：支持实时成员统计、并排预览与会话跳转，完整拓扑泳道将在 Wave 3 上线。'
      )
    );
  }

  async function refresh(opts?: { forceRefresh?: boolean }): Promise<void> {
    if (unmounted) return;
    if (!currentConvId) {
      data = null;
      errorText = '';
      loading = false;
      render();
      return;
    }

    const seq = ++requestSeq;
    const targetConv = currentConvId;
    loading = true;
    errorText = '';
    render();

    try {
      const res = await options.callHost('insights.fleet', {
        conversationId: targetConv,
        forceRefresh: Boolean(opts?.forceRefresh)
      }) as InsightsFleetResponse;
      if (unmounted || seq !== requestSeq || targetConv !== currentConvId) return;
      data = res && typeof res === 'object' ? res : null;
      loading = false;
      if (data && data.summary) {
        options.onBadgeUpdate?.({
          conversationId: targetConv,
          fleetMemberCount: Number(data.summary.totalMembers || data.members?.length || 0),
          fleetRunningCount: Number(data.summary.runningCount || 0)
        });
      }
      render();
    } catch (err: any) {
      if (unmounted || seq !== requestSeq || targetConv !== currentConvId) return;
      loading = false;
      errorText = String(err?.message || '读取编队数据失败');
      render();
    }
  }

  function setConversation(conversationId: string): void {
    const nextId = String(conversationId || '').trim();
    if (nextId === currentConvId && data) return;
    currentConvId = nextId;
    data = null;
    liveSummary = null;
    errorText = '';
    void refresh();
  }

  function notifyLiveUpdate(live: LiveConversationSummary | null): void {
    if (unmounted) return;
    liveSummary = live || null;
    render();
  }

  function unmount(): void {
    if (unmounted) return;
    unmounted = true;
    requestSeq += 1;
    if (root.parentNode) {
      root.parentNode.removeChild(root);
    }
    clearNode(root);
  }

  render();
  void refresh();

  return {
    refresh,
    setConversation,
    notifyLiveUpdate,
    unmount
  };
}
