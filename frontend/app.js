/**
 * app.js — WebSocket client, CEO console, and activity log controller
 */

/* ============================================================
 * 中文化：把数据层的英文枚举/标识映射成中文显示
 *
 * 为什么不在数据里直接改成中文？
 *   因为 department 参与后端逻辑（layout.py 用它算办公室分区），
 *   role / level 也是枚举。直接改数据会让布局和逻辑错乱。
 *   所以统一在**显示层**做映射，数据保持原样。
 * ============================================================ */

const ZH_DEPT = {
  'HR': '人力',
  'Operations': '运营',
  'Engineering': '工程',
  'Design': '设计',
  'Sales': '销售',
  'Executive': '管理层',
  'CEO Office': 'CEO 办公室',
  'Marketing': '市场',
  'Unassigned': '未分配',
  'All Departments': '全部部门',
};

const ZH_ROLE = {
  'CEO': 'CEO',
  'HR': '人力',
  'COO': '运营总监',
  'EA': '行政助理',
  'CSO': '销售总监',
  'Engineer': '工程师',
  'Designer': '设计师',
  'Analyst': '分析师',
  'DevOps': '运维',
  'QA': '测试',
  'Marketing': '市场',
  'Manager': '经理',
};

const ZH_LEVEL = {
  1: '初级',
  2: '中级',
  3: '高级',
  4: '创始',
  5: 'CEO',
};

const ZH_SKILL = {
  'leadership': '领导力',
  'strategy': '战略',
  'hiring': '招聘',
  'reviews': '绩效评审',
  'people_management': '人员管理',
  'operations': '运营',
  'tool_management': '工具管理',
  'task_analysis': '任务分析',
  'task_routing': '任务调度',
  'project_management': '项目管理',
  'sales_management': '销售管理',
  'contract_review': '合同评审',
  'client_relations': '客户关系',
};

/** 部门名 -> 中文 */
function zhDept(d) {
  if (!d) return '未分配';
  return ZH_DEPT[d] || d;
}

/** 角色名 -> 中文 */
function zhRole(r) {
  if (!r) return '-';
  return ZH_ROLE[r] || r;
}

/** 等级数字 -> 中文 */
function zhLevel(n) {
  if (n === undefined || n === null || n === '') return '-';
  return ZH_LEVEL[n] || ('L' + n);
}

/** 技能标识 -> 中文（多个用逗号连） */
function zhSkills(s) {
  if (!s) return '-';
  const arr = Array.isArray(s) ? s : String(s).split(/[,，]/);
  return arr.map(x => ZH_SKILL[String(x).trim()] || String(x).trim()).join('、');
}

// 任务状态：取自 core/task_lifecycle.py 的 TaskPhase 九态，
// 外加后台任务 / 审批用到的几个旁路状态。
const ZH_TASK_STATUS = {
  pending: '待处理',
  processing: '处理中',
  holding: '挂起',
  completed: '已完成',
  accepted: '已验收',
  finished: '已归档',
  failed: '失败',
  blocked: '受阻',
  cancelled: '已取消',
  running: '运行中',
  stopped: '已停止',
  archived: '已归档',
  pending_confirmation: '待确认',
  waiting_review: '待评审',
  updated: '已更新',
};

// 职位标题：后端有时把 title 直接写成级别（如创始员工就是 "Founding"），
// 这时按“级别 → 岗位名”降级显示，避免名册上出现 Founding 这种英文级别词。
const ZH_LEVEL_TITLE = {
  'Founding': '创始员工',
  'Junior': '初级',
  'Mid': '中级',
  'Senior': '高级',
  'CEO': '首席执行官',
};

/** 员工职位 -> 中文（title 是级别词时退回岗位名） */
function zhTitle(emp) {
  const t = emp && emp.title;
  if (t && ZH_LEVEL_TITLE[t]) return ZH_LEVEL_TITLE[t];
  return zhRole(t || (emp && emp.role));
}

/** 任务状态 -> 中文 */
function zhTaskStatus(s) {
  if (!s) return '-';
  return ZH_TASK_STATUS[s] || s;
}

const ROLE_EMOJI = {
  Engineer: '💻', Designer: '🎨', Analyst: '📊',
  DevOps: '🔧', QA: '🧪', Marketing: '📢',
  '游戏工程师': '🎮', '游戏策划': '🎯',
  '项目经理': '📋', Manager: '📋',
  HR: '💼', COO: '⚙️',
};

class AppController {
  constructor() {
    this.ws = null;
    this.reconnectDelay = 1000;
    this.viewingRoomId = null;
    this.viewingEmployeeId = null;
    // Meeting agenda cache per room (room_id → agenda data)
    this._meetingAgendaCache = {};
    // Dashboard cost auto-refresh timer
    this._dashboardCostTimer = null;
    // Input history (up/down arrow)
    this._inputHistory = JSON.parse(localStorage.getItem('ceo_input_history') || '[]');
    this._historyIndex = -1;
    this._historyDraft = '';
    // Task attachment files
    this._taskPendingFiles = [];
    // Cooldown: prevent accidental double-submit (key → timestamp)
    this._actionCooldowns = {};
    // Board view: track which project's plugin tab is being viewed
    this._viewingBoardProjectId = null;
    // Unread message counts per channel (channelId → count)
    this._unreadCounts = {};
    // Cached company defaults for candidate hire warnings/choices
    this._companyLlmDefaults = null;
    // 实时工作区面板状态
    this._wsProjectId = null;
    this._wsProjectDir = '';
    this._wsFiles = [];
    this._wsRecent = [];
    this._wsCurrentFile = '';
    this._wsPending = {};
    this._wsRefreshTimer = null;
    // 项目流程图状态
    this._flowData = null;
    this._flowView = 'tree';
    this._flowZoom = 1;
    this._flowLayout = null;
    this._flowSelected = null;
    this._flowPanX = 0;                   // 无限画布平移偏移（不受滚动边界限制）
    this._flowPanY = 0;
    this._flowDidDrag = false;
    this._flowRuntimeMode = 'deps';       // 运行逻辑：任务依赖 / 代码调用
    this._flowEmptyProjects = new Set();  // 无代码产物的项目，不画图
    this._flowEnrichTimer = null;         // 代码更新后的增量补图节流
    // Initialize plugin system before connecting
    window.pluginLoader.init().then(() => {
      this.connect();
      this.bindUI();
      // 刷新页面后：对上次打开的项目自动检查代码变化并补图
      const lastPid = localStorage.getItem('omc_last_project_id');
      if (lastPid) setTimeout(() => this._autoEnrichFlowGraph(lastPid), 1200);
    });
    this.bindCollapsibles();
    this._initPanelDividers();
  }

  // ===== WebSocket =====
  connect() {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${location.host}/ws`;

    this.ws = new WebSocket(wsUrl);

    this.ws.onopen = () => {
      this.reconnectDelay = 1000;
      const statusEl = document.getElementById('connection-status');
      statusEl.textContent = '● 在线';
      statusEl.classList.add('online');
      // Hide reconnecting overlay
      document.getElementById('reconnecting-overlay').classList.add('hidden');
      // Clear restart banner after successful reconnect (server restarted)
      const banner = document.getElementById('code-update-banner');
      if (banner) {
        banner.classList.add('hidden');
        const applyBtn = document.getElementById('code-update-apply-btn');
        if (applyBtn) { applyBtn.textContent = '应用'; applyBtn.disabled = false; }
      }
      this.bootstrap();
      // 服务从停止恢复后自动补图（之前请求失败会被静默跳过）
      const lastPid = localStorage.getItem('omc_last_project_id');
      if (lastPid) setTimeout(() => this._autoEnrichFlowGraph(lastPid), 1500);
    };

    this.ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        this.handleMessage(msg);
      } catch (e) {
        console.error('WebSocket 解析失败：', e);
      }
    };

    this.ws.onclose = () => {
      const statusEl = document.getElementById('connection-status');
      statusEl.textContent = '● 离线';
      statusEl.classList.remove('online');
      // Show reconnecting overlay
      document.getElementById('reconnecting-overlay').classList.remove('hidden');
      setTimeout(() => this.connect(), this.reconnectDelay);
      this.reconnectDelay = Math.min(this.reconnectDelay * 2, 10000);
    };

    this.ws.onerror = () => {};
  }

  async bootstrap() {
    try {
      const t0 = performance.now();
      // Single API call replaces 6 parallel fetches
      const data = await fetch('/api/bootstrap').then(r => r.json());
      const { employees, tasks, rooms, tools, activity_log, version, office_layout } = data;
      console.debug(`[bootstrap] /api/bootstrap took ${(performance.now() - t0).toFixed(0)}ms`);

      this._cachedEmployees = employees || [];
      this.updateRoster(employees);
      this.updateOneononeDropdown(employees);
      this.updateProjectsPanel();
      this._refreshProductSelector();
      if (window.officeRenderer) {
        window.officeRenderer.updateState({
          employees, meeting_rooms: rooms, tools, office_layout,
        });
      }
      // Show version
      if (version) {
        document.getElementById('app-version').textContent = `v${version}`;
      }
      // Store onboarding timestamp for announcements filtering
      if (data.onboarding_timestamp) {
        localStorage.setItem('onboarding-timestamp', data.onboarding_timestamp);
      }
      // Update counters
      document.getElementById('employee-count').textContent = `👥 ${employees.length}`;
      document.getElementById('tool-count').textContent = `🔧 ${tools.length}`;
      const freeRooms = rooms.filter(r => !r.is_booked).length;
      document.getElementById('room-count').textContent = `🏢 ${freeRooms}/${rooms.length}`;
      // Restore meeting agenda cache from room data (survives page refresh)
      for (const room of rooms) {
        if (room.agenda && room.agenda.items && room.agenda.items.length > 0) {
          this._meetingAgendaCache[room.id] = room.agenda;
        }
      }
      // Refresh meeting modal if open
      if (this.viewingRoomId) {
        const room = rooms.find(r => r.id === this.viewingRoomId);
        if (room) this._refreshMeetingModalStatus(room);
      }
      // Render historical activity log entries
      if (activity_log && activity_log.length > 0) {
        this._renderHistoricalActivityLog(activity_log);
      }
      // Restore pending candidate shortlist modal if HR submitted candidates
      this._restorePendingCandidates();
      // Restore onboarding progress modal if there's an active onboarding
      this._restoreOnboardingProgress();

      // Lazy-load full task tree summaries in background (non-blocking)
      this._lazyLoadTaskTrees();
    } catch (e) {
      console.error('初始化失败：', e);
    }
  }

  async _lazyLoadTaskTrees() {
    // After initial render, fetch task queue to overlay progress on project cards
    try {
      this.updateProjectsPanel();
    } catch (e) {
      console.debug('[bootstrap] lazy tree load failed:', e);
    }
  }

  async _restoreOnboardingProgress() {
    try {
      const data = await fetch('/api/onboarding/status').then(r => r.json());
      const batches = data.batches || {};
      if (Object.keys(batches).length === 0) return;

      // Restore modal for each active batch
      for (const [batchId, batch] of Object.entries(batches)) {
        const items = batch.items || {};
        if (Object.keys(items).length === 0) continue;

        // Build selections array to pass to _showOnboardingProgress
        const selections = Object.entries(items).map(([cid, info]) => ({
          candidate_id: cid, role: info.role || '', name: info.name || cid,
        }));

        // Show the modal with all candidates
        this._onboardingBatchId = batchId;
        this._showOnboardingProgress(selections);

        // Replay each candidate's current step
        for (const [cid, info] of Object.entries(items)) {
          this._handleOnboardingProgress({
            candidate_id: cid,
            step: info.step,
            message: info.message || '',
            name: info.name,
          });
        }
      }
    } catch (e) {
      console.warn('恢复入职进度失败：', e);
    }
  }

  async _fetchAndRenderOfficeLayout() {
    try {
      const stateData = await fetch('/api/state').then(r => r.json());
      if (window.officeRenderer && stateData.office_layout) {
        window.officeRenderer.updateState({ office_layout: stateData.office_layout });
      }
    } catch (e) {
      console.warn('获取办公室布局失败：', e);
    }
  }

  async _fetchAndRenderRoster() {
    const employees = await fetch('/api/employees').then(r => r.json());
    this._cachedEmployees = employees || [];
    this.updateRoster(employees);
    this.updateOneononeDropdown(employees);
    if (window.officeRenderer) {
      window.officeRenderer.updateState({ employees });
    }
    document.getElementById('employee-count').textContent = `👥 ${employees.length}`;
  }

  async _fetchAndRenderRooms() {
    const rooms = await fetch('/api/rooms').then(r => r.json());
    if (window.officeRenderer) {
      window.officeRenderer.updateState({ meeting_rooms: rooms });
    }
    const freeRooms = rooms.filter(r => !r.is_booked).length;
    document.getElementById('room-count').textContent = `🏢 ${freeRooms}/${rooms.length}`;
    // Refresh meeting modal if open
    if (this.viewingRoomId) {
      const room = rooms.find(r => r.id === this.viewingRoomId);
      if (room) this._refreshMeetingModalStatus(room);
    }
  }

  async _fetchAndRenderTools() {
    const tools = await fetch('/api/tools').then(r => r.json());
    if (window.officeRenderer) {
      window.officeRenderer.updateState({ tools });
    }
    document.getElementById('tool-count').textContent = `🔧 ${tools.length}`;
  }

  handleMessage(msg) {
    // Handle tick-based state_changed
    if (msg.type === 'state_changed') {
      const c = msg.changed || [];
      if (c.includes('employees'))       this._fetchAndRenderRoster();
      if (c.includes('rooms'))          this._fetchAndRenderRooms();
      if (c.includes('tools'))          this._fetchAndRenderTools();
      if (c.includes('office_layout'))  this._fetchAndRenderOfficeLayout();
      if (c.includes('culture') && !document.getElementById('company-culture-modal').classList.contains('hidden')) {
        this._renderCompanyCulture();
      }
      if (c.includes('products') || c.includes('projects')) {
        this.updateProjectsPanel();
        this._refreshProductSelector();
      }
      if (c.includes('overhead') && !document.getElementById('dashboard-modal').classList.contains('hidden')) {
        clearTimeout(this._dashboardCostTimer);
        this._dashboardCostTimer = setTimeout(() => this._renderDashboard(), 2000);
      }
      return;
    }

    // Handle connected message — bootstrap from REST API
    if (msg.type === 'connected') {
      this.bootstrap();
      return;
    }

    // Unified message handler — handles both legacy ceo_session_message and new conversation_message
    if (msg.type === 'ceo_session_message' || msg.type === 'conversation_message') {
      const p = msg.payload || msg;
      const channelId = p.conv_id || p.project_id;

      // Update unread count if not currently viewing this channel
      if (channelId && channelId !== this._currentConvId && channelId !== this._currentCeoProject) {
        this._unreadCounts[channelId] = (this._unreadCounts[channelId] || 0) + 1;
        this._renderUnreadBadges();
      }

      this._refreshCeoProjectList();

      // Hide typing indicator when agent replies (non-CEO sender)
      if (p.sender !== 'ceo') {
        this._hideCeoTyping();
      }

      // Route to terminal if viewing this channel — project path
      if (this._currentCeoProject && this._currentCeoProject === p.project_id && this._ceoTerm) {
        this._ceoTerm.appendMessage({
          role: p.sender || 'system',
          text: p.text || p.message,
          source: p.source_employee || 'system',
        });
      // Route to terminal — 1-on-1, EA chat, or product planning path
      } else if (this._currentConvId === p.conv_id && this._ceoTerm && (this._currentConvType === 'oneonone' || this._currentConvType === 'ea_chat' || this._currentConvType === 'product')) {
        if (p.sender !== 'ceo' && p.text != null) {
          // Product planning conversations are with the EA — label them
          // the same as ea_chat. 1-on-1s show the employee's nickname.
          const source = (this._currentConvType === 'ea_chat' || this._currentConvType === 'product')
            ? '玲珑阁 (EA)'
            : this._resolveEmployeeNickname(p.employee_id || this._currentConvEmployeeId || '');
          this._ceoTerm.appendMessage({
            role: 'system',
            text: p.text,
            source,
          });
        }
      } else if (this._chatPanel && p.conv_id === this._chatPanel.getConvId() && p.text != null) {
        // ChatPanel path (only for non-terminal conversations)
        this._chatPanel.appendMessage(p);
      }

      this.updateProjectsPanel();
      return;
    }
    if (msg.type === 'conversation_phase') {
      const p = msg.payload || msg;
      if (p.phase === 'closed' && this._chatPanel && p.conv_id === this._chatPanel.getConvId()) {
        this._chatPanel.setInputEnabled(false);
      }
      // Refresh 1-on-1 list when a conversation closes
      if (p.phase === 'closed') {
        this._refreshOneononeList();
        // If we were viewing this closed conversation, show a notice
        if (this._currentConvId === p.conv_id && this._ceoTerm) {
          this._ceoTerm.appendMessage({
            role: 'system',
            text: '一对一沟通已结束。',
            source: 'system',
          });
          this._currentConvId = null;
          this._currentConvType = null;
          this._currentConvEmployeeId = null;
        }
      }
      return;
    }

    // Log the event
    const formatters = {
      'state_snapshot':     () => {
        const now = new Date().toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
        const el = document.getElementById('last-sync-time');
        if (el) el.textContent = `同步 ${now}`;
        return null;
      },
      'ceo_task_submitted': (p) => ({ text: `📋 任务：${p.task}`, cls: 'ceo', agent: 'CEO' }),
      'agent_thinking':     (p) => ({ text: `💭 ${p.message}`, cls: (msg.agent || '').toLowerCase(), agent: msg.agent }),
      'agent_done':         (p) => { this._hideCeoTyping(); return { text: `✅ ${zhRole(p.role)} 完成：${p.summary}`, cls: (p.role || '').toLowerCase(), agent: p.role }; },
      'employee_hired':     (p) => ({ text: `🎉 新员工入职：${p.name}（${zhRole(p.role)}）`, cls: 'hr', agent: 'HR' }),
      'employee_fired':     (p) => ({ text: `🚪 离职：${p.name}${p.nickname ? '(' + p.nickname + ')' : ''} — ${p.reason || ''}`, cls: 'hr', agent: 'HR' }),
      'employee_rehired':   (p) => ({ text: `🔄 重新录用：${p.name}${p.nickname ? '(' + p.nickname + ')' : ''}（${zhRole(p.role)}）`, cls: 'hr', agent: 'CEO' }),
      'employee_reviewed':  (p) => ({ text: `📊 季度评审：#${p.id} — 评分 ${p.score}`, cls: 'hr', agent: 'HR' }),
      'okr_updated':        (p) => ({ text: `🎯 已更新 OKR：#${p.employee_id}`, cls: 'hr', agent: 'HR' }),
      'onboarding_started': (p) => ({ text: `📋 开始入职：${p.name}`, cls: 'hr', agent: 'HR' }),
      'onboarding_completed': (p) => ({ text: `✅ 入职完成：${p.name}`, cls: 'hr', agent: 'HR' }),
      'talent_profile_error': (p) => {
        const fields = (p.missing_fields || []).join(', ');
        const lines = [];
        lines.push(`${ANSI.red}${ANSI.bold}人才档案出错${ANSI.reset}`);
        lines.push('');
        lines.push(`${ANSI.cyan}人才 ID：${ANSI.reset}  ${p.talent_id || '未知'}`);
        if (fields) lines.push(`${ANSI.cyan}缺失字段：${ANSI.reset} ${ANSI.yellow}${fields}${ANSI.reset}`);
        if (p.talent_link) lines.push(`${ANSI.cyan}仓库：${ANSI.reset}    ${p.talent_link}`);
        lines.push('');
        lines.push(`${ANSI.dim}请联系该人才的提供者修复此问题。${ANSI.reset}`);
        if (p.talent_link) lines.push(`${ANSI.dim}你也可以在人才仓库里提交 issue。${ANSI.reset}`);
        this._showXtermAlert('人才档案出错', lines);
        return { text: `人才档案出错：${p.talent_id}`, cls: 'hr', agent: 'HR' };
      },
      'probation_review':   (p) => ({ text: `📋 试用期评审：#${p.id} — ${p.passed ? '通过' : '未通过'}`, cls: 'hr', agent: 'HR' }),
      'pip_started':        (p) => ({ text: `⚠️ 已启动绩效改进计划：#${p.id}`, cls: 'hr', agent: 'HR' }),
      'pip_resolved':       (p) => ({ text: `✅ 绩效改进计划已结案：#${p.id}`, cls: 'hr', agent: 'HR' }),
      'exit_interview_started': (p) => ({ text: `🚪 离职面谈：${p.name}`, cls: 'hr', agent: 'HR' }),
      'exit_interview_completed': (p) => ({ text: `📄 离职面谈完成：${p.name}`, cls: 'hr', agent: 'HR' }),
      'tool_added':         (p) => ({ text: `🔧 新工具接入：${p.name}`, cls: 'coo', agent: 'COO' }),
      'guidance_start':     (p) => ({ text: `📖 ${p.name} 正在进行一对一沟通…`, cls: 'guidance', agent: 'CEO' }),
      'guidance_noted':     (p) => ({ text: `🎓 ${p.name}：${p.acknowledgment}`, cls: 'guidance', agent: p.name }),
      'guidance_end':       (p) => ({ text: `📖 与 ${p.name} 的一对一沟通已结束`, cls: 'guidance', agent: 'CEO' }),
      'meeting_booked':     (p) => {
        return { text: `🏢 已预订会议室：${p.room_name || ''}`, cls: 'coo', agent: 'COO' };
      },
      'meeting_released':   (p) => {
        // Keep chat history for viewing after meeting ends
        return { text: `🏢 已释放会议室：${p.room_name || ''}`, cls: 'coo', agent: 'COO' };
      },
      'meeting_denied':     (p) => ({ text: `🚫 会议室申请被拒：当前没有可用会议室`, cls: 'coo', agent: 'COO' }),
      'routine_phase':      (p) => ({ text: `🔄 ${p.phase}：${p.message}`, cls: 'system', agent: 'ROUTINE' }),
      'meeting_report_ready': (p) => {
        // Legacy event — no longer enqueues for CEO review (EA handles approval)
        return { text: `📄 会议纪要将要生成（EA 已审核）`, cls: 'system', agent: 'EA' };
      },
      'meeting_report_complete': (p) => {
        return { text: `📄 会议纪要已生成（EA 已批准）`, cls: 'system', agent: 'EA' };
      },
      'recurring_action_items': (p) => {
        const items = (p.items || []).map(i => `  - ${i}`).join('\n');
        return { text: `⚠️ ${p.message || '反复出现的问题'}：\n${items}`, cls: 'ceo', agent: 'EA' };
      },
      'meeting_chat':       (p) => {
        const roomId = p.room_id || '';
        // If this room is currently being viewed, append the message live
        if (this.viewingRoomId === roomId) {
          const chatEntry = {
            speaker: p.speaker,
            role: p.role,
            message: p.message,
            time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
          };
          this._appendChatMessage(chatEntry);
        }
        return { text: `💬 [${p.speaker}] ${p.message || ''}`, cls: 'system', agent: 'MEETING' };
      },
      'meeting_agenda_update': (p) => {
        // Cache agenda state so it survives modal close/reopen
        if (p.room_id) this._meetingAgendaCache[p.room_id] = p;
        if (this.viewingRoomId === p.room_id) {
          this._renderMeetingAgenda(p);
        }
        return null; // no activity log entry
      },
      'workflow_updated':    (p) => ({ text: `📋 工作流已更新：${p.name}`, cls: 'ceo', agent: 'CEO' }),
      'candidates_ready':   (p) => {
        this.showCandidateSelection(p);
        const totalCandidates = (p.roles || []).reduce((sum, r) => sum + (r.candidates || []).length, 0) || (p.candidates || []).length;
        return { text: `📋 HR 简历筛选完成：${(p.roles || []).length || 1} 个岗位共 ${totalCandidates} 位候选人`, cls: 'hr', agent: 'HR' };
      },
      'onboarding_progress': (p) => {
        this._handleOnboardingProgress(p);
        return null; // no log entry, modal handles it
      },
      'file_edit_proposed':  (p) => {
        return { text: `📝 文件修改申请：${p.rel_path} — ${p.reason}`, cls: 'ceo', agent: p.proposed_by || 'AGENT' };
      },
      'file_edit_applied':   (p) => ({ text: `✅ 文件已更新：${p.rel_path}`, cls: 'ceo', agent: 'CEO' }),
      'file_edit_rejected':  (p) => ({ text: `❌ 文件修改被驳回：${p.rel_path}`, cls: 'ceo', agent: 'CEO' }),
      'hiring_request_ready': (p) => {
        return { text: `📋 COO 已自动批准招聘：${zhRole(p.role)} — ${p.reason}（hire_id: ${p.hire_id}）`, cls: 'coo', agent: 'COO' };
      },
      'hiring_request_decided': (p) => {
        return { text: `${p.approved ? '✅' : '❌'} 招聘${p.approved ? '已确认' : '被驳回'}：${zhRole(p.role)}`, cls: 'ceo', agent: 'CEO' };
      },
      'open_popup':          (p) => {
        this.openPopup(p);
        return { text: `📢 ${p.title || '通知'}`, cls: 'system', agent: p.agent || '系统' };
      },
      'approval_request':    (p) => {
        // 危险指令请示：同一弹窗里显示指令内容和用途，阻塞后端直到 CEO 决策
        this.showApprovalModal(p);
        return { text: `⚠️ 等待批准：${p.tool_name || '危险指令'}`, cls: 'warning', agent: '系统' };
      },
      'request_credentials': (p) => {
        this.openPopup({ ...p, type: 'credentials' });
        return { text: `🔑 ${p.title || '需要填写凭证'}`, cls: 'system', agent: p.agent || '系统' };
      },
      'agent_task_update':   (p) => {
        // In-place update: use WS payload directly instead of REST re-fetch
        if (this.viewingEmployeeId && p.employee_id === this.viewingEmployeeId && p.task) {
          this._updateTaskBoardCard(p.task);
        }
        return { text: `📋 ${p.employee_id} 任务：${zhTaskStatus(p.task?.status || 'updated')}`, cls: 'system', agent: 'AGENT' };
      },
      'dispatch_status_change': (p) => {
        // Refresh the active plugin tab if viewing that project
        if (this._viewingBoardProjectId && p.project_id) {
          const activeTab = document.querySelector('.project-tab.active');
          if (activeTab && activeTab.dataset.tab && activeTab.dataset.tab.startsWith('plugin-')) {
            const pluginId = activeTab.dataset.tab.replace('plugin-', '');
            const container = document.querySelector(`.project-tab-content[data-tab="${activeTab.dataset.tab}"]`);
            if (container) {
              window.pluginLoader.render(pluginId, this._viewingBoardProjectId, container, {escHtml: this._escHtml, projectId: this._viewingBoardProjectId});
            }
          }
        }
        return null;
      },
      'tree_update': (p) => {
        if (this._treeRenderer && this._currentTreeProjectId === p.project_id) {
          if (p.event_type === 'node_added') {
            this._treeRenderer.addNode(p.node_id, p.data);
          } else {
            this._treeRenderer.updateNode(p.node_id, p.data);
          }
        }
        return null;
      },
      'ceo_report': (p) => {
        this._showProjectReportModal(p);
        return { text: `📊 项目报告：${p.subject}`, cls: 'ceo', agent: '系统' };
      },
      'background_task_update': (p) => {
        const bgModal = document.getElementById('bg-tasks-modal');
        if (bgModal && !bgModal.classList.contains('hidden')) {
          // In-place update: use WS payload to update list item
          this._updateBgTaskListItem(p);
          // Refresh detail view if viewing this specific task
          if (this._bgTaskSelected && this._bgTaskSelected === p.id) {
            this._updateBgTaskDetailStatus(p);
          }
        }
        return { text: `后台任务 ${p.id || '?'}：${zhTaskStatus(p.status)}`, cls: 'system', agent: '系统' };
      },
      'cron_status_change': (p) => {
        // Layer 2: refresh cron list if viewing this employee.
        // Uses REST fetch (not in-place DOM update) because the cron list
        // is small and the payload lacks the full cron config needed to render.
        if (this.viewingEmployeeId && p.employee_id === this.viewingEmployeeId) {
          this._fetchCronList(this.viewingEmployeeId);
        }
        return null;
      },
      'review_reminder': (p) => {
        const nodes = p.overdue_nodes || [];
        if (!nodes.length) return null;
        const summaries = nodes.map(n => {
          const mins = Math.round(n.waiting_seconds / 60);
          return `${n.employee_id}: ${n.description || ''} (${mins}m)`;
        });
        return { text: `⏰ 有 ${nodes.length} 个任务等待评审：\n${summaries.join('\n')}`, cls: 'ceo', agent: '系统' };
      },
      'code_update_available': (p) => {
        this._showCodeUpdateBanner(p.count, p.changed_files);
        return null;
      },
      'frontend_update_available': (p) => {
        console.log('[hot-reload] Frontend files changed, reloading...', p.changed_files);
        setTimeout(() => location.reload(), 300);
        return null;
      },
      'backend_restart_scheduled': (p) => {
        if (p.immediate) {
          this._showRestartBanner('正在重启服务…');
        } else {
          this._showRestartBanner('代码有更新 — 任务完成后自动重启');
        }
        return null;
      },
      'agent_log':           (p) => {
        // 实时工作区：跟踪工具读写的文件，写完立刻刷新产物列表
        this._wsOnAgentLog(p);
        // Real-time append: use WS payload directly instead of re-polling REST
        if (this.viewingEmployeeId && p.employee_id === this.viewingEmployeeId && p.log) {
          // Skip if REST fetch is in-flight (renderLogs will do a full refresh)
          if (this._logFetchInFlight) return null;
          if (this._empXterm) {
            // Employee xterm still receives string content
            const xtermLog = { ...p.log };
            if (typeof xtermLog.content === 'object' && xtermLog.content !== null) {
              xtermLog.content = xtermLog.content.content || JSON.stringify(xtermLog.content);
            }
            this._empXterm.appendLog(xtermLog);
          }
        }

        // CEO conversation: route tool_call / tool_result events
        if (p.project_id && this._ceoTerm && this._currentCeoProject) {
          const currentBase = this._currentCeoProject.split('/')[0];
          const eventBase = p.project_id.split('/')[0];
          if (currentBase === eventBase) {
            if (p.log?.type === 'tool_call') {
              const content = p.log.content;
              if (typeof content === 'object' && content !== null) {
                this._ceoTerm.appendToolCall({
                  employeeId: p.employee_id,
                  toolName: content.tool_name || '?',
                  toolArgs: content.tool_args || {},
                });
              }
            } else if (p.log?.type === 'tool_result') {
              const content = p.log.content;
              if (typeof content === 'object' && content !== null) {
                this._ceoTerm.updateToolCall(p.employee_id, {
                  toolName: content.tool_name || '?',
                  toolResult: content.tool_result || '',
                });
              }
            }
          }
        }

        return null;  // don't spam the activity log
      },
      'activity':            (p) => ({ text: p.message || '', cls: 'system', agent: '系统' }),
      'acp_update': (p) => {
        const { kind, employee_id, data } = p;
        switch (kind) {
          case 'message':
            console.debug('[ACP] message from', employee_id, data?.content?.substring?.(0, 100));
            break;
          case 'thought':
            console.debug('[ACP] thought from', employee_id);
            break;
          case 'tool_call_start':
            console.debug('[ACP] tool call:', data?.name, 'from', employee_id);
            break;
          case 'tool_call_progress':
            console.debug('[ACP] tool progress from', employee_id);
            break;
          case 'plan':
            console.debug('[ACP] plan update from', employee_id, data?.entries?.length, 'steps');
            break;
          case 'usage':
            console.debug('[ACP] usage from', employee_id, data);
            break;
          case 'commands':
            console.debug('[ACP] commands from', employee_id);
            break;
          case 'mode':
            console.debug('[ACP] mode change:', data?.mode_id, 'for', employee_id);
            break;
          default:
            console.debug('[ACP] unknown kind:', kind, 'from', employee_id);
        }
        return null; // no activity log entry
      },
    };

    const formatter = formatters[msg.type];
    if (formatter) {
      const result = formatter(msg.payload || {});
      if (result) {
        const { text, cls, agent } = result;
        this.logEntry(agent || '系统', text, cls);
      }
    }
  }

  // ===== Collapsible panels =====
  bindCollapsibles() {
    document.querySelectorAll('.collapsible-header').forEach(header => {
      header.addEventListener('click', () => {
        const targetId = header.getAttribute('data-target');
        const body = document.getElementById(targetId);
        if (!body) return;

        const isCollapsed = body.classList.contains('collapsed');
        if (isCollapsed) {
          body.classList.remove('collapsed');
          header.classList.remove('collapsed');
        } else {
          body.classList.add('collapsed');
          header.classList.add('collapsed');
        }
      });
    });
  }

  // ===== Panel Divider Drag (removed — grid gap replaces dividers) =====
  _initPanelDividers() {
    // Draggable resize handles for all grid panel borders
    this._gridResizer = new GridResizer();
  }

  // ===== Cancel Task (used by project card overlay) =====
  async _cancelTask(projectId) {
    if (!confirm('确定要取消这个任务吗？')) return;
    try {
      const resp = await fetch(`/api/task/${projectId}/abort`, { method: 'POST' });
      const data = await resp.json();
      if (data.status === 'ok') {
        this.updateProjectsPanel();
      }
    } catch (e) {
      console.error('取消任务失败：', e);
    }
  }

  // ===== Roster =====
  updateRoster(employees) {
    const roster = document.getElementById('roster-list');
    roster.innerHTML = '';

    // Read current filter values
    const filterRole = document.getElementById('roster-filter-role')?.value || '';
    const filterDept = document.getElementById('roster-filter-dept')?.value || '';
    const filterLevel = document.getElementById('roster-filter-level')?.value || '';

    // Populate filter dropdowns with unique values (only once per update)
    this._populateRosterFilters(employees);

    // CEO card (always first, not subject to filters)
    const ceoCard = document.createElement('div');
    ceoCard.className = 'roster-card';
    ceoCard.innerHTML = `
      <img class="roster-avatar" src="/api/employees/00001/avatar"
           onerror="this.style.display='none'" />
      <div class="roster-info">
        <div class="roster-name" style="color: #ffd700;">👑 CEO（你）</div>
        <div class="roster-role"><span class="roster-empnum">#00001</span> 首席执行官</div>
      </div>
    `;
    roster.appendChild(ceoCard);

    // Sort by employee_number (ascending)
    const sorted = [...employees].sort((a, b) => {
      const na = a.employee_number || '99999';
      const nb = b.employee_number || '99999';
      return na.localeCompare(nb);
    });

    // Apply filters
    const filtered = sorted.filter(emp => {
      if (filterRole && emp.role !== filterRole) return false;
      if (filterDept && emp.department !== filterDept) return false;
      if (filterLevel && String(emp.level) !== filterLevel) return false;
      return true;
    });

    for (const emp of filtered) {
      const card = document.createElement('div');
      card.className = 'roster-card';
      const roleIcon = emp.role === 'HR' ? '💼' : emp.role === 'COO' ? '⚙️' : '🤖';
      const listeningBadge = emp.is_listening
        ? '<span class="roster-listening">📖 会议中…</span>'
        : '';
      const remoteBadge = emp.remote
        ? '<span class="roster-remote">🌐 Remote</span>'
        : '';
      const probationBadge = emp.probation
        ? '<span class="roster-badge probation">PROBATION</span>'
        : '';
      const pipBadge = emp.pip
        ? '<span class="roster-badge pip">PIP</span>'
        : '';
      const guidanceCount = (emp.guidance_notes || []).length;
      const guidanceBadge = guidanceCount > 0
        ? `<span style="color: #aa66ff; font-size: 6px;"> [${guidanceCount} 条指导]</span>`
        : '';
      const nn = emp.nickname ? `(${emp.nickname})` : '';
      const empNum = emp.employee_number ? `#${emp.employee_number}` : '';
      const title = emp.title || emp.role;
      // Latest quarter score
      const hist = emp.performance_history || [];
      const latestScore = hist.length > 0 ? hist[hist.length - 1].score : '-';
      const scoreClass = latestScore === 3.75 ? ' high' : latestScore === 3.25 ? ' low' : '';
      const qTasks = emp.current_quarter_tasks || 0;
      const levelPrefix = emp.level ? `${zhLevel(emp.level)}·` : '';
      card.innerHTML = `
        <img class="roster-avatar" src="/api/employees/${emp.id}/avatar"
             onerror="this.style.display='none'" />
        <div class="roster-info">
          <div class="roster-name">${roleIcon} ${levelPrefix}${emp.name} ${nn}${guidanceBadge}${remoteBadge}${probationBadge}${pipBadge}</div>
          <div class="roster-role"><span class="roster-empnum">${empNum}</span> ${zhTitle(emp)}</div>
          <div class="roster-quarter">${(emp.skills || []).slice(0, 3).map(s => ZH_SKILL[s] || s).join('、') || `季度任务：${qTasks}/3`}</div>
          ${listeningBadge}
        </div>
        <div class="roster-score${scoreClass}">${latestScore}</div>
      `;
      // Click on roster card also opens employee detail
      card.style.cursor = 'pointer';
      card.addEventListener('click', () => this.openEmployeeDetail(emp));
      roster.appendChild(card);
    }
  }

  _populateRosterFilters(employees) {
    const roleSelect = document.getElementById('roster-filter-role');
    const deptSelect = document.getElementById('roster-filter-dept');
    const levelSelect = document.getElementById('roster-filter-level');
    if (!roleSelect || !deptSelect || !levelSelect) return;

    const curRole = roleSelect.value;
    const curDept = deptSelect.value;
    const curLevel = levelSelect.value;

    const roles = [...new Set(employees.map(e => e.role).filter(Boolean))].sort();
    const depts = [...new Set(employees.map(e => e.department).filter(Boolean))].sort();
    const levels = [...new Set(employees.map(e => e.level))].sort((a, b) => a - b);

    
    roleSelect.innerHTML = '<option value="">全部角色</option>' +
      roles.map(r => `<option value="${r}"${r === curRole ? ' selected' : ''}>${zhRole(r)}</option>`).join('');
    deptSelect.innerHTML = '<option value="">全部部门</option>' +
      depts.map(d => `<option value="${d}"${d === curDept ? ' selected' : ''}>${zhDept(d)}</option>`).join('');
    levelSelect.innerHTML = '<option value="">全部级别</option>' +
      levels.map(l => `<option value="${l}"${String(l) === curLevel ? ' selected' : ''}>${zhLevel(l)}</option>`).join('');
  }

  _onRosterFilterChange() {
    this._fetchAndRenderRoster();
  }

  // ===== Activity Log (xterm.js terminal) =====
  _activityLogAnsi = {
    ceo: ANSI.brightCyan, hr: ANSI.yellow, coo: ANSI.green, ea: ANSI.yellow,
    system: ANSI.gray, meeting: ANSI.green, guidance: ANSI.dim,
    routine: ANSI.dim, agent: ANSI.cyan,
  }

  _activityTypeMap = {
    'pull_meeting': (e) => ({ agent: 'MEETING', text: `${e.topic || '会议'}（${e.rounds || 0} 轮）` }),
    'knowledge_deposited': (e) => ({ agent: '系统', text: `沉淀知识：${e.name || ''}` }),
    'employee_hired': (e) => ({ agent: 'HR', text: `新员工入职：${e.name || ''}（${zhRole(e.role)}）` }),
    'employee_fired': (e) => ({ agent: 'HR', text: `离职：${e.name || ''}` }),
    'tool_added': (e) => ({ agent: 'COO', text: `新工具接入：${e.name || ''}` }),
    'ceo_task': (e) => ({ agent: 'CEO', text: `任务：${e.task || ''}` }),
    'meeting_booked': (e) => ({ agent: 'COO', text: `已预订会议室：${e.room_name || ''}` }),
    'meeting_released': (e) => ({ agent: 'COO', text: `已释放会议室：${e.room_name || ''}` }),
    'promotion': (e) => ({ agent: 'HR', text: `升职：${e.name || ''}` }),
  }

  _ensureActivityXterm() {
    if (this._activityXterm) return;
    const el = document.getElementById('activity-log');
    if (!el || typeof XTermLog === 'undefined') return;
    el.innerHTML = '';
    this._activityXterm = new XTermLog(el, { fontSize: 10 });
  }

  _renderHistoricalActivityLog(entries) {
    this._ensureActivityXterm();
    if (!this._activityXterm) return;
    const fallback = (e) => ({ agent: (e.type || 'SYS').toUpperCase(), text: `${e.name || e.topic || e.task || e.type || ''}` });
    for (const e of entries) {
      const { agent, text } = (this._activityTypeMap[e.type] || fallback)(e);
      const ts = e.timestamp ? e.timestamp.substring(11, 19) : '';
      const color = this._activityLogAnsi[agent.toLowerCase()] || ANSI.gray;
      const prefix = ts ? `${ANSI.gray}${ts}${ANSI.reset} ` : '';
      this._activityXterm.writeln(`${prefix}${color}${agent}${ANSI.reset} ${text}`);
    }
  }

  logEntry(agent, message, cssClass = 'system') {
    this._ensureActivityXterm();
    if (!this._activityXterm) return;
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false, hour:'2-digit', minute:'2-digit', second:'2-digit' });
    const color = this._activityLogAnsi[cssClass] || this._activityLogAnsi[agent.toLowerCase()] || ANSI.gray;
    this._activityXterm.writeln(`${ANSI.gray}${time}${ANSI.reset} ${color}${agent}${ANSI.reset} ${message}`);
    this._activityXterm.scrollToBottom();
  }

  // ===== UI Bindings =====
  bindUI() {
    const hrBtn = document.getElementById('hr-review-btn');

    // 初始化右侧实时工作区面板
    this._initWorkspacePanel();

    // 危险指令审批：页面刷新后恢复仍未决的请示
    this._startApprovalPolling();

    // Initialize CEO Terminal (xterm.js-based)
    this._initCeoTerminal();

    // DND toggle button
    this._initDndToggle();

    // Create Product modal
    this._initCreateProductModal();

    // Product selector feedback
    this._initProductSelector();

    hrBtn?.addEventListener('click', () => {
      hrBtn.disabled = true;
      this.logEntry('CEO', '🔄 Triggering quarterly review...', 'ceo');
      fetch('/api/hr/review', { method: 'POST' })
        .then(r => r.json())
        .then(data => {
          if (data.error) {
            this.logEntry('系统', `评审失败：${data.error}`, 'system');
          } else {
            this.logEntry('HR', '📋 季度评审任务已交给 HR', 'hr');
          }
          setTimeout(() => { hrBtn.disabled = false; }, 5000);
        })
        .catch(err => {
          this.logEntry('系统', `错误：${err.message}`, 'system');
          hrBtn.disabled = false;
        });
    });

    // Code update banner bindings
    document.getElementById('code-update-apply-btn').addEventListener('click', () => {
      const btn = document.getElementById('code-update-apply-btn');
      btn.disabled = true;
      btn.textContent = '应用中…';
      fetch('/api/admin/apply-code-update', { method: 'POST' })
        .then(r => r.json())
        .then(data => {
          if (data.status === 'deferred') {
            btn.textContent = '等待任务…';
            // Will auto-restart when tasks complete; reconnect logic handles the rest
          }
        })
        .catch(err => console.error('[apply-code-update] failed:', err));
    });
    document.getElementById('code-update-dismiss-btn').addEventListener('click', () => {
      document.getElementById('code-update-banner').classList.add('hidden');
    });

    // Product detail modal close
    document.getElementById('product-close-btn')?.addEventListener('click', () => {
      document.getElementById('product-modal').classList.add('hidden');
    });
    document.getElementById('product-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'product-modal') {
        document.getElementById('product-modal').classList.add('hidden');
      }
    });

    // Roster filter bindings
    ['roster-filter-role', 'roster-filter-dept', 'roster-filter-level'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('change', () => this._onRosterFilterChange());
    });

    // EA auto-reply toggle in CEO Inbox header
    const eaToggleEl = document.getElementById('ea-autoreply-toggle');
    const eaCheckbox = document.getElementById('ea-autoreply-checkbox');
    if (eaToggleEl) {
      // Prevent collapsible header click from toggling when clicking the EA toggle
      eaToggleEl.addEventListener('click', (e) => e.stopPropagation());
    }
    if (eaCheckbox) {
      eaCheckbox.addEventListener('change', () => {
        if (this._currentConvNodeId) {
          this._toggleEaAutoReply(this._currentConvNodeId, eaCheckbox.checked);
        }
      });
    }

    // 1-on-1 meeting modal bindings
    const oneononeModal = document.getElementById('oneonone-modal');
    // Meeting button removed from toolbar — meetings now via /1on1, /allhands, /discuss
    document.getElementById('oneonone-close-btn').addEventListener('click', () => this.closeOneononeModal());
    document.getElementById('oneonone-close-btn2').addEventListener('click', () => this.closeOneononeModal());
    oneononeModal.addEventListener('click', (e) => {
      if (e.target === oneononeModal) this.closeOneononeModal();
    });
    // Meeting type selector — show/hide employee dropdown
    document.getElementById('meeting-type-select').addEventListener('change', () => {
      const type = document.getElementById('meeting-type-select').value;
      const empRow = document.getElementById('oneonone-employee-select-row');
      const startBtn = document.getElementById('oneonone-start-btn');
      if (type === 'oneonone') {
        empRow.style.display = '';
        startBtn.disabled = !document.getElementById('oneonone-target').value;
      } else {
        empRow.style.display = 'none';
        startBtn.disabled = false;
      }
    });
    document.getElementById('oneonone-target').addEventListener('change', () => {
      const type = document.getElementById('meeting-type-select').value;
      if (type === 'oneonone') {
        document.getElementById('oneonone-start-btn').disabled = !document.getElementById('oneonone-target').value;
      }
    });
    document.getElementById('oneonone-start-btn').addEventListener('click', () => this.startOneonone());
    document.getElementById('oneonone-send-btn').addEventListener('click', () => this.sendOneononeMessage());
    this._oneononeInputHistory = [];   // CEO messages sent this session
    this._oneononeHistoryIdx = -1;     // -1 = not browsing history
    this._oneononeSavedDraft = '';      // save current draft when browsing
    document.getElementById('oneonone-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.sendOneononeMessage();
      } else if (e.key === 'ArrowUp' && !e.shiftKey) {
        const ta = e.target;
        // Only intercept if cursor is at the start (no multiline navigation needed)
        if (ta.selectionStart === 0 && this._oneononeInputHistory.length > 0) {
          e.preventDefault();
          if (this._oneononeHistoryIdx === -1) {
            this._oneononeSavedDraft = ta.value;
            this._oneononeHistoryIdx = this._oneononeInputHistory.length - 1;
          } else if (this._oneononeHistoryIdx > 0) {
            this._oneononeHistoryIdx--;
          }
          ta.value = this._oneononeInputHistory[this._oneononeHistoryIdx];
        }
      } else if (e.key === 'ArrowDown' && !e.shiftKey) {
        const ta = e.target;
        if (this._oneononeHistoryIdx !== -1) {
          e.preventDefault();
          if (this._oneononeHistoryIdx < this._oneononeInputHistory.length - 1) {
            this._oneononeHistoryIdx++;
            ta.value = this._oneononeInputHistory[this._oneononeHistoryIdx];
          } else {
            // Back to draft
            this._oneononeHistoryIdx = -1;
            ta.value = this._oneononeSavedDraft;
          }
        }
      }
    });
    document.getElementById('oneonone-end-btn').addEventListener('click', () => this.endOneononeMeeting());

    // Meeting room modal bindings
    document.getElementById('meeting-close-btn').addEventListener('click', () => this.closeMeetingRoom());
    document.getElementById('meeting-modal').addEventListener('click', (e) => {
      if (e.target.id === 'meeting-modal') this.closeMeetingRoom();
    });
    // CEO chat in meeting room
    document.getElementById('meeting-ceo-send-btn').addEventListener('click', () => this._sendMeetingRoomMessage());
    document.getElementById('meeting-ceo-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this._sendMeetingRoomMessage();
      }
    });

    // Employee detail modal bindings
    document.getElementById('emp-avatar-upload-input').addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (!file || !this.viewingEmployeeId) return;
      const reader = new FileReader();
      reader.onload = async () => {
        const resp = await fetch(`/api/employees/${this.viewingEmployeeId}/avatar`, {
          method: 'POST',
          body: new Uint8Array(reader.result),
          headers: { 'Content-Type': 'application/octet-stream' },
        });
        if (resp.ok) {
          const avatarImg = document.getElementById('emp-detail-avatar');
          avatarImg.src = `/api/employees/${this.viewingEmployeeId}/avatar?t=${Date.now()}`;
          avatarImg.style.display = '';
        }
      };
      reader.readAsArrayBuffer(file);
      e.target.value = '';
    });
    document.getElementById('employee-close-btn').addEventListener('click', () => this.closeEmployeeDetail());
    document.getElementById('employee-modal').addEventListener('click', (e) => {
      if (e.target.id === 'employee-modal') this.closeEmployeeDetail();
    });
    // Listen for OAuth popup completion — callback page sends postMessage('oauth_done')
    window.addEventListener('message', (e) => {
      if (e.data === 'oauth_done' && this.viewingEmployeeId) {
        this._loadModelOrApiKeySection(this.viewingEmployeeId);
        this.logEntry('系统', 'OAuth 登录完成，员工已通过认证。', 'system');
      }
    });

    // Reload data button
    document.getElementById('reload-toolbar-btn')?.addEventListener('click', () => this.adminReload());

    // Operations dashboard modal bindings
    document.getElementById('dashboard-toolbar-btn').addEventListener('click', () => this.openDashboard());
    document.getElementById('dashboard-close-btn').addEventListener('click', () => this.closeDashboard());
    document.getElementById('dashboard-modal').addEventListener('click', (e) => {
      if (e.target.id === 'dashboard-modal') this.closeDashboard();
    });

    // Background Tasks modal bindings
    document.getElementById('bg-tasks-toolbar-btn').addEventListener('click', () => this.openBackgroundTasks());
    document.getElementById('bg-tasks-close-btn').addEventListener('click', () => this.closeBackgroundTasks());
    document.getElementById('bg-tasks-modal').addEventListener('click', (e) => {
      if (e.target.id === 'bg-tasks-modal') this.closeBackgroundTasks();
    });

    // Candidate selection modal bindings
    document.getElementById('candidate-close-btn').addEventListener('click', () => this.closeCandidateModal());
    document.getElementById('candidate-modal').addEventListener('click', (e) => {
      if (e.target.id === 'candidate-modal') this.closeCandidateModal();
    });
    document.getElementById('candidate-batch-hire-btn').addEventListener('click', () => this.batchHireCandidates());
    document.getElementById('onboarding-done-btn').addEventListener('click', () => {
      const toast = document.getElementById('onboarding-progress-modal');
      toast.classList.add('hidden');
      this._onboardingItems = null;
      document.getElementById('onboarding-progress-list').innerHTML = '';
      document.getElementById('onboarding-done-btn').classList.add('hidden');
      // Tell backend to clear completed batches so they don't re-appear on refresh
      if (this._onboardingBatchId) {
        fetch('/api/onboarding/dismiss', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ batch_id: this._onboardingBatchId }),
        }).catch(err => console.warn('关闭入职批次失败：', err));
      }
      this._onboardingBatchId = null;
    });
    document.getElementById('onboarding-toggle-btn').addEventListener('click', () => {
      const toast = document.getElementById('onboarding-progress-modal');
      toast.classList.toggle('collapsed');
      const btn = document.getElementById('onboarding-toggle-btn');
      btn.textContent = toast.classList.contains('collapsed') ? '\u25B6' : '\u25BC';
    });

    // Talent pool modal bindings
    document.getElementById('talent-pool-close-btn').addEventListener('click', () => this.closeTalentPool());
    document.getElementById('talent-pool-modal').addEventListener('click', (e) => {
      if (e.target.id === 'talent-pool-modal') this.closeTalentPool();
    });

    // Interview chatbot modal bindings
    document.getElementById('interview-close-btn').addEventListener('click', () => this.closeInterviewModal());
    document.getElementById('interview-modal').addEventListener('click', (e) => {
      if (e.target.id === 'interview-modal') this.closeInterviewModal();
    });
    document.getElementById('interview-back-btn').addEventListener('click', () => this.closeInterviewModal());
    document.getElementById('interview-ask-btn').addEventListener('click', () => this.askInterviewQuestion());
    document.getElementById('interview-question').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.askInterviewQuestion();
      }
    });
    document.getElementById('interview-hire-btn').addEventListener('click', () => {
      if (this._interviewingCandidate) {
        this.hireCandidateFromInterview();
      }
    });

    // Company culture modal bindings
    document.getElementById('company-culture-toolbar-btn').addEventListener('click', () => this.openCompanyCulture());
    document.getElementById('company-culture-close-btn').addEventListener('click', () => this.closeCompanyCulture());
    document.getElementById('company-culture-modal').addEventListener('click', (e) => {
      if (e.target.id === 'company-culture-modal') this.closeCompanyCulture();
    });
    document.getElementById('company-culture-add-btn').addEventListener('click', () => this.addCultureItem());
    document.getElementById('company-culture-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this.addCultureItem(); }
    });

    // Company direction modal bindings
    document.getElementById('company-direction-toolbar-btn').addEventListener('click', () => this.openCompanyDirection());
    document.getElementById('company-direction-close-btn').addEventListener('click', () => this.closeCompanyDirection());
    document.getElementById('company-direction-modal').addEventListener('click', (e) => {
      if (e.target.id === 'company-direction-modal') this.closeCompanyDirection();
    });
    document.getElementById('company-direction-save-btn').addEventListener('click', () => this.saveCompanyDirection());

    // 1-on-1 file upload
    document.getElementById('oneonone-file-input').addEventListener('change', (e) => {
      this._handleOneononeFileSelect(e.target.files);
      e.target.value = '';
    });

    // CEO task file upload (element may not exist if terminal mode)
    document.getElementById('task-file-input')?.addEventListener('change', (e) => {
      this._handleTaskFileSelect(e.target.files);
      e.target.value = '';
    });

    // Abort all tasks (panic button)
    document.getElementById('abort-all-toolbar-btn')?.addEventListener('click', async () => {
        if (!confirm('要停止「全公司」所有正在跑的任务吗？\n这会取消所有员工的全部在跑任务（产物会保留）。')) return;
        try {
            const resp = await fetch('/api/abort-all', { method: 'POST' });
            const data = await resp.json();
            if (data.status === 'ok') {
                console.log('全部中止结果：', data);
            } else {
                this._showToast(data.detail || data.message || '全部中止失败', 'error');
            }
        } catch (e) {
            console.error('全部中止失败：', e);
            this._showToast('全部中止失败', 'error');
        }
    });

    // Ex-employee wall modal bindings
    document.getElementById('ex-employee-toolbar-btn').addEventListener('click', () => this.openExEmployeeWall());
    document.getElementById('ex-employee-close-btn').addEventListener('click', () => this.closeExEmployeeWall());
    document.getElementById('ex-employee-modal').addEventListener('click', (e) => {
      if (e.target.id === 'ex-employee-modal') this.closeExEmployeeWall();
    });

    // Project wall modal bindings
    document.getElementById('project-close-btn').addEventListener('click', () => this.closeProjectWall());
    document.getElementById('project-modal').addEventListener('click', (e) => {
      if (e.target.id === 'project-modal') this.closeProjectWall();
    });
    // Workflow modal bindings
    document.getElementById('workflow-close-btn').addEventListener('click', () => this.closeWorkflowPanel());
    document.getElementById('workflow-cancel-btn').addEventListener('click', () => this.closeWorkflowPanel());
    document.getElementById('workflow-edit-btn').addEventListener('click', () => this.toggleWorkflowEdit());
    document.getElementById('workflow-save-btn').addEventListener('click', () => this.saveWorkflow());
    // Close modal on overlay click
    document.getElementById('workflow-modal').addEventListener('click', (e) => {
      if (e.target.id === 'workflow-modal') this.closeWorkflowPanel();
    });

    // Generic popup modal bindings
    document.getElementById('generic-popup-close-btn').addEventListener('click', () => this.closePopup());
    document.getElementById('generic-popup-modal').addEventListener('click', (e) => {
      if (e.target.id === 'generic-popup-modal') this.closePopup();
    });

    // Settings floating panel: toggle via toolbar button
    this._settingsLoaded = false;
    const settingsBtn = document.getElementById('settings-toolbar-btn');
    const settingsPanel = document.getElementById('settings-floating-panel');
    if (settingsBtn && settingsPanel) {
      settingsBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        settingsPanel.classList.toggle('hidden');
        if (!settingsPanel.classList.contains('hidden')) {
          // Position below the button using fixed positioning
          const rect = settingsBtn.getBoundingClientRect();
          settingsPanel.style.top = (rect.bottom + 4) + 'px';
          settingsPanel.style.right = (window.innerWidth - rect.right) + 'px';
          if (!this._settingsLoaded) {
            this._settingsLoaded = true;
            this._renderApiSettings();
          }
          this._renderSystemCrons();  // Always refresh cron status
          this._renderMemorySettings();  // 长期记忆：每次打开都重新读盘
        }
      });
      document.addEventListener('click', (e) => {
        if (!settingsPanel.contains(e.target) && e.target !== settingsBtn) {
          settingsPanel.classList.add('hidden');
        }
      });
    }

    // Announcements bell
    const bellBtn = document.getElementById('announcements-toolbar-btn');
    const bellPanel = document.getElementById('announcements-panel');
    if (bellBtn && bellPanel) {
      bellBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        bellPanel.classList.toggle('hidden');
        if (!bellPanel.classList.contains('hidden')) {
          this._loadAnnouncements();
          // Mark as read
          document.getElementById('announcements-badge')?.classList.add('hidden');
        }
      });
      document.addEventListener('click', (e) => {
        if (!bellPanel.contains(e.target) && e.target !== bellBtn) {
          bellPanel.classList.add('hidden');
        }
      });
      // Auto-check on startup
      setTimeout(() => this._checkAnnouncementsBadge(), 15000);
    }

    // Settings sub-section toggle
    document.querySelectorAll('.settings-section-header').forEach(hdr => {
      hdr.addEventListener('click', () => {
        const targetId = hdr.getAttribute('data-target');
        const body = document.getElementById(targetId);
        if (body) {
          hdr.classList.toggle('collapsed');
          body.classList.toggle('collapsed');
        }
      });
    });

    // Font size slider (0-9px boost, 10 levels)
    const slider = document.getElementById('font-boost-slider');
    const label = document.getElementById('font-boost-label');
    if (slider) {
      const applyBoost = (val) => {
        document.documentElement.style.setProperty('--font-boost', `${val}px`);
        localStorage.setItem('font-boost', val);
        if (label) label.textContent = val > 0 ? `+${val}px` : '0px';
      };
      slider.addEventListener('input', () => applyBoost(slider.value));
      // Restore saved
      const saved = localStorage.getItem('font-boost');
      if (saved !== null) {
        slider.value = saved;
        applyBoost(saved);
      }
    }

    // Listen for OAuth popup completion (company-level)
    window.addEventListener('message', (e) => {
      if (e.data === 'oauth_done' && this._settingsLoaded) {
        setTimeout(() => this._renderApiSettings(), 500);
      }
    });
  }

  // ===== 1-on-1 Meeting (Conversational Chat) =====
  updateOneononeDropdown(employees) {
    const select = document.getElementById('oneonone-target');
    const currentVal = select.value;
    select.innerHTML = '<option value="">-- 选择员工 --</option>';
    for (const emp of employees) {
      const opt = document.createElement('option');
      opt.value = emp.id;
      const icon = emp.role === 'HR' ? '💼' : emp.role === 'COO' ? '⚙️' : '🤖';
      opt.textContent = `${icon} ${emp.name} (${emp.role})`;
      if (emp.is_listening) opt.textContent += ' 📖';
      select.appendChild(opt);
    }
    if (currentVal) select.value = currentVal;
  }

  async startOneonone() {
    const meetingType = document.getElementById('meeting-type-select').value;
    this._meetingType = meetingType;

    if (meetingType === 'all_hands' || meetingType === 'discussion') {
      return this._startGroupMeeting(meetingType);
    }

    // 1-on-1 → use unified conversation module in right panel
    const select = document.getElementById('oneonone-target');
    const empId = select.value;
    if (!empId) return;

    this.closeOneononeModal();
    await this._startOneononeConversation(empId);
  }

  async _startGroupMeeting(meetingType) {
    const startBtn = document.getElementById('oneonone-start-btn');
    startBtn.disabled = true;

    const res = await fetch('/api/meeting/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: meetingType }),
    }).then(r => r.json()).catch(e => ({ error: e.message }));

    startBtn.disabled = false;

    if (res.error) {
      this._showToast(res.error, 'error');
      return;
    }

    this._oneononeEmployeeId = '__group_meeting__';
    this._oneononeHistory = [];
    this._oneononeInputHistory = [];
    this._oneononeHistoryIdx = -1;
    this._oneononePendingFiles = [];

    // Switch to chat phase
    document.getElementById('oneonone-setup').classList.add('hidden');
    document.getElementById('oneonone-chat-phase').classList.remove('hidden');

    const typeLabel = meetingType === 'all_hands' ? '全员大会' : '讨论';
    document.getElementById('oneonone-chat-title').textContent = `🎓 ${typeLabel}会议`;

    const chat = document.getElementById('oneonone-chat');
    chat.innerHTML = '';
    const participantNames = res.participants.map(p => p.nickname || p.name).join(', ');
    this._addOneononeSystemMsg(`${typeLabel} meeting started in ${res.room_name}. Participants: ${participantNames}`);

    if (meetingType === 'all_hands') {
      this._addOneononeSystemMsg('全员大会模式：发送你的讲话，员工会静默吸收。');
    } else {
      this._addOneononeSystemMsg('Discussion mode: Send a message to start discussion. Employees will compete to respond.');
    }

    const textarea = document.getElementById('oneonone-input');
    textarea.value = '';
    textarea.style.height = 'auto';
    textarea.focus();
  }

  _addOneononeSystemMsg(text) {
    const chat = document.getElementById('oneonone-chat');
    const div = document.createElement('div');
    div.className = 'chat-msg-system';
    div.textContent = text;
    chat.appendChild(div);
    this._scrollOneononeToBottom();
  }

  _addOneononeBubble(sender, text, type) {
    const chat = document.getElementById('oneonone-chat');
    const bubble = document.createElement('div');
    bubble.className = `chat-bubble ${type}`;
    const avatar = type === 'outgoing' ? '👔' : '🤖';
    bubble.innerHTML = `
      <div class="bubble-avatar">${avatar}</div>
      <div class="bubble-content">
        <div class="bubble-sender">${this._escapeHtml(sender)}</div>
        <div class="bubble-text">${this._escapeHtml(text)}</div>
      </div>
    `;
    chat.appendChild(bubble);
    this._scrollOneononeToBottom();
  }

  _scrollOneononeToBottom() {
    const container = document.querySelector('#oneonone-chat-phase .chat-container');
    if (container) container.scrollTop = container.scrollHeight;
  }

  async sendOneononeMessage() {
    const textarea = document.getElementById('oneonone-input');
    const message = textarea.value.trim();
    const hasFiles = this._oneononePendingFiles && this._oneononePendingFiles.length > 0;
    if ((!message && !hasFiles) || !this._oneononeEmployeeId) return;

    // Group meeting — use meeting/chat endpoint
    if (this._oneononeEmployeeId === '__group_meeting__') {
      return this._sendGroupMeetingMessage(message);
    }

    // Upload files first if any
    let attachments = [];
    const filePreviewData = hasFiles ? [...this._oneononePendingFiles] : [];
    if (hasFiles) {
      attachments = await this._uploadOneononeFiles();
    }

    // Show CEO bubble with image previews
    const displayText = message || '(attachment)';
    if (filePreviewData.length > 0) {
      // Build bubble with images
      const chat = document.getElementById('oneonone-chat');
      const bubble = document.createElement('div');
      bubble.className = 'chat-bubble outgoing';
      let attachHtml = '';
      for (const f of filePreviewData) {
        if (f.type === 'image') {
          attachHtml += `<img class="bubble-image" src="${f.dataUrl}" alt="attachment" style="max-height:80px;margin-top:4px;" />`;
        } else {
          attachHtml += `<div class="bubble-file" style="font-size:6px;color:var(--pixel-cyan);">📎 ${f.name}</div>`;
        }
      }
      bubble.innerHTML = `
        <div class="bubble-avatar">👔</div>
        <div class="bubble-content">
          <div class="bubble-sender">CEO</div>
          <div class="bubble-text">${this._escapeHtml(displayText)}</div>
          ${attachHtml}
        </div>
      `;
      chat.appendChild(bubble);
      this._scrollOneononeToBottom();
    } else {
      this._addOneononeBubble('CEO', displayText, 'outgoing');
    }

    this._oneononeInputHistory.push(message);
    this._oneononeHistoryIdx = -1;
    this._oneononeSavedDraft = '';
    textarea.value = '';
    textarea.style.height = 'auto';

    // Show typing
    const typing = document.getElementById('oneonone-typing');
    typing.classList.remove('hidden');
    this._scrollOneononeToBottom();
    const sendBtn = document.getElementById('oneonone-send-btn');
    sendBtn.disabled = true;

    fetch('/api/oneonone/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        employee_id: this._oneononeEmployeeId,
        message,
        history: this._oneononeHistory,
        attachments,
      }),
    })
      .then(r => {
        if (!r.ok) return r.text().then(t => ({ error: `Server error (${r.status}): ${t}` }));
        return r.json();
      })
      .then(data => {
        typing.classList.add('hidden');
        if (data.error) {
          this._addOneononeSystemMsg(`错误：${data.error}`);
        } else {
          // Record history
          this._oneononeHistory.push({ role: 'ceo', content: message });
          this._oneononeHistory.push({ role: 'employee', content: data.response });

          const empMatch = (window.officeRenderer?.state?.employees || []).find(e => e.id === this._oneononeEmployeeId);
          const empName = empMatch ? empMatch.name : 'Employee';
          this._addOneononeBubble(empName, data.response, 'incoming');
        }
      })
      .catch(err => {
        typing.classList.add('hidden');
        this._addOneononeSystemMsg(`错误：${err.message}`);
      })
      .finally(() => { sendBtn.disabled = false; });
  }

  async _sendGroupMeetingMessage(message) {
    const textarea = document.getElementById('oneonone-input');
    this._addOneononeBubble('CEO', message, 'outgoing');
    this._oneononeInputHistory.push(message);
    this._oneononeHistoryIdx = -1;
    textarea.value = '';
    textarea.style.height = 'auto';

    const typing = document.getElementById('oneonone-typing');
    typing.classList.remove('hidden');
    this._scrollOneononeToBottom();
    const sendBtn = document.getElementById('oneonone-send-btn');
    sendBtn.disabled = true;

    try {
      const res = await fetch('/api/meeting/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message }),
      }).then(r => r.json());

      typing.classList.add('hidden');

      if (res.error) {
        this._addOneononeSystemMsg(`错误：${res.error}`);
      } else if (res.responses) {
        for (const r of res.responses) {
          const display = r.nickname || r.name || 'Employee';
          this._addOneononeBubble(display, r.message, 'incoming');
        }
        if (res.responses.length === 0 && this._meetingType === 'discussion') {
          this._addOneononeSystemMsg('暂时没人发言。再发一条消息，或结束会议。');
        }
      }
    } catch (err) {
      typing.classList.add('hidden');
      this._addOneononeSystemMsg(`错误：${err.message}`);
    } finally {
      sendBtn.disabled = false;
    }
  }

  endOneononeMeeting() {
    if (!this._oneononeEmployeeId) return;

    // Group meeting — use meeting/end endpoint
    if (this._oneononeEmployeeId === '__group_meeting__') {
      return this._endGroupMeeting();
    }

    const endBtn = document.getElementById('oneonone-end-btn');
    endBtn.disabled = true;
    this._addOneononeSystemMsg('正在结束会议…复盘对话中…');

    fetch('/api/oneonone/end', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        employee_id: this._oneononeEmployeeId,
        history: this._oneononeHistory,
      }),
    })
      .then(r => {
        if (!r.ok) return r.text().then(t => ({ error: `Server error (${r.status}): ${t}` }));
        return r.json();
      })
      .then(data => {
        if (data.error) {
          this._addOneononeSystemMsg(`错误：${data.error}`);
        } else {
          if (data.principles_updated) {
            this._addOneononeSystemMsg('会议已结束。已根据对话更新工作准则。');
            this.logEntry('CEO', `🎓 1-on-1 ended — principles updated`, 'guidance');
          } else {
            this._addOneononeSystemMsg('会议已结束，无需更新准则。');
            this.logEntry('CEO', `🎓 1-on-1 ended — casual chat`, 'guidance');
          }
        }
      })
      .catch(err => {
        this._addOneononeSystemMsg(`错误：${err.message}`);
      })
      .finally(() => {
        endBtn.disabled = false;
        this._oneononeEmployeeId = null;
        this._oneononeHistory = [];
      });
  }

  async _endGroupMeeting() {
    const endBtn = document.getElementById('oneonone-end-btn');
    endBtn.disabled = true;
    const sendBtn = document.getElementById('oneonone-send-btn');
    sendBtn.disabled = true;
    this._addOneononeSystemMsg('正在结束会议…EA 在总结行动项…');

    try {
      const data = await fetch('/api/meeting/end', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }).then(r => r.json());

      if (data.error) {
        this._addOneononeSystemMsg(`错误：${data.error}`);
      } else {
        const ap = data.action_points || [];
        if (ap.length > 0) {
          this._addOneononeSystemMsg(`Meeting concluded. ${ap.length} action point(s):`);
          for (const point of ap) {
            this._addOneononeSystemMsg(`  • ${point}`);
          }
          if (data.project_id) {
            this._addOneononeSystemMsg(`Project created: ${data.project_id}`);
          }
          this.logEntry('CEO', `🎓 Meeting ended — ${ap.length} action points → project created`, 'guidance');
        } else {
          this._addOneononeSystemMsg('Meeting concluded. No action points — informational only.');
          this.logEntry('CEO', `🎓 Meeting ended — informational`, 'guidance');
        }
      }
    } catch (err) {
      this._addOneononeSystemMsg(`错误：${err.message}`);
    } finally {
      endBtn.disabled = false;
      sendBtn.disabled = false;
      this._oneononeEmployeeId = null;
      this._oneononeHistory = [];
      this._meetingType = null;
    }
  }

  closeOneononeModal() {
    // If in a meeting, end it first
    if (this._oneononeEmployeeId && this._oneononeHistory && this._oneononeHistory.length > 0) {
      this.endOneononeMeeting();
    } else if (this._oneononeEmployeeId) {
      // Reset meeting state without calling end (no history = nothing to reflect on)
      this._oneononeEmployeeId = null;
      this._oneononeHistory = [];
    }
    document.getElementById('oneonone-modal').classList.add('hidden');
    // Reset to setup phase for next time
    document.getElementById('oneonone-setup').classList.remove('hidden');
    document.getElementById('oneonone-chat-phase').classList.add('hidden');
  }

  // ===== Employee Detail Modal =====
  openEmployeeDetail(emp) {
    const modal = document.getElementById('employee-modal');

    this.viewingEmployeeId = emp.id;

    // Avatar
    const avatarImg = document.getElementById('emp-detail-avatar');
    avatarImg.src = `/api/employees/${emp.id}/avatar?t=${Date.now()}`;
    avatarImg.onerror = function() { this.style.display = 'none'; };
    avatarImg.onload = function() { this.style.display = ''; };

    // Populate data
    const roleIcon = emp.role === 'HR' ? '💼' : emp.role === 'COO' ? '⚙️' : '🤖';
    document.getElementById('emp-modal-title').textContent = `${roleIcon} ${emp.name || ''} 详情`;
    document.getElementById('emp-detail-number').textContent = emp.employee_number || '-';
    document.getElementById('emp-detail-name').textContent = emp.name || '-';
    document.getElementById('emp-detail-nickname').textContent = emp.nickname || '-';
    document.getElementById('emp-detail-department').textContent = zhDept(emp.department);
    document.getElementById('emp-detail-role').textContent = zhTitle(emp);
    document.getElementById('emp-detail-level').textContent = zhLevel(emp.level);
    document.getElementById('emp-detail-skills').textContent = zhSkills(emp.skills);

    // Permissions — render as tags
    const permsEl = document.getElementById('emp-detail-permissions');
    const perms = emp.permissions || [];
    if (perms.length) {
      permsEl.innerHTML = perms.map(p => `<span class="perm-tag perm-${p}">${p}</span>`).join(' ');
    } else {
      permsEl.textContent = '-';
    }

    // Salary
    const salaryEl = document.getElementById('emp-detail-salary');
    salaryEl.textContent = emp.salary_per_1m_tokens ? `$${emp.salary_per_1m_tokens}/1M tokens` : '-';

    // Performance history — quarter cards
    const perfEl = document.getElementById('emp-detail-perf-wrapper');
    const hist = emp.performance_history || [];
    const qTasks = emp.current_quarter_tasks || 0;
    let perfHtml = '<div class="perf-quarters">';
    // Show up to 3 past quarters
    for (let i = 0; i < 3; i++) {
      if (i < hist.length) {
        const q = hist[i];
        const cls = q.score === 3.75 ? 'high' : q.score === 3.25 ? 'low' : 'mid';
        perfHtml += `<div class="perf-quarter-card ${cls}"><div class="pq-label">Q${i + 1}</div><div class="pq-score">${q.score}</div></div>`;
      } else {
        perfHtml += `<div class="perf-quarter-card empty"><div class="pq-label">Q${i + 1}</div><div class="pq-score">-</div></div>`;
      }
    }
    perfHtml += '</div>';
    perfHtml += `<div class="perf-current-q">本季度：已完成 ${qTasks}/3</div>`;
    perfEl.innerHTML = perfHtml;

    // HR badges (probation / PIP)
    const hrBadgesEl = document.getElementById('emp-detail-hr-badges');
    let badgesHtml = '';
    if (emp.probation) badgesHtml += '<span class="roster-badge probation">PROBATION</span>';
    if (emp.pip) badgesHtml += '<span class="roster-badge pip">PIP</span>';
    if (!emp.onboarding_completed) badgesHtml += '<span class="roster-badge onboarding">ONBOARDING</span>';
    hrBadgesEl.innerHTML = badgesHtml;

    // OKRs
    const okrSection = document.getElementById('emp-detail-okr-section');
    const okrEl = document.getElementById('emp-detail-okrs');
    const okrs = emp.okrs || [];
    if (okrs.length > 0) {
      okrSection.classList.remove('hidden');
      let okrHtml = '';
      for (const okr of okrs) {
        const progress = okr.progress || 0;
        okrHtml += `<div class="okr-item">
          <div class="okr-objective">${okr.objective || okr.title || '-'}</div>
          <div class="okr-progress-bar"><div class="okr-progress-fill" style="width:${progress}%"></div></div>
          <div class="okr-progress-text">${progress}%</div>
        </div>`;
      }
      okrEl.innerHTML = okrHtml;
    } else {
      okrSection.classList.add('hidden');
    }

    // Work principles (rendered as Markdown)
    const principlesEl = document.getElementById('emp-detail-principles');
    const principles = emp.work_principles || '';
    if (principles) {
      principlesEl.innerHTML = `<div class="md-rendered">${this._renderMarkdown(principles)}</div>`;
      principlesEl.classList.remove('empty-hint');
    } else {
      principlesEl.innerHTML = '<span class="empty-hint">还没有工作准则</span>';
    }

    // Guidance notes (rendered as Markdown)
    const guidanceEl = document.getElementById('emp-detail-guidance');
    const notes = emp.guidance_notes || [];
    if (notes.length > 0) {
      guidanceEl.innerHTML = '';
      for (const note of notes) {
        const item = document.createElement('div');
        item.className = 'guidance-note-item md-rendered';
        item.innerHTML = this._renderMarkdown(note);
        guidanceEl.appendChild(item);
      }
    } else {
      guidanceEl.innerHTML = '<span class="empty-hint">还没有一对一记录</span>';
    }

    // 1-on-1 button
    const oneononeBtn = document.getElementById('emp-oneonone-btn');
    if (oneononeBtn) {
      oneononeBtn.onclick = () => {
        this.closeEmployeeDetail();
        this._startOneononeConversation(emp.id);
      };
    }

    // Fire button — hidden for founding employees (Lv.4+)
    const fireBtn = document.getElementById('emp-fire-btn');
    if (emp.level >= 4) {
      fireBtn.style.display = 'none';
    } else {
      fireBtn.style.display = '';
      fireBtn.onclick = () => this._confirmFireEmployee(emp);
    }

    // Talent Pool button — only for HR (00001)
    let talentPoolBtn = document.getElementById('emp-talent-pool-btn');
    if (!talentPoolBtn) {
      talentPoolBtn = document.createElement('button');
      talentPoolBtn.id = 'emp-talent-pool-btn';
      talentPoolBtn.className = 'pixel-btn emp-fire-btn';
      talentPoolBtn.textContent = '📋 人才库';
      talentPoolBtn.style.marginRight = '8px';
      const fireBtn2 = document.getElementById('emp-fire-btn');
      fireBtn2.parentNode.insertBefore(talentPoolBtn, fireBtn2);
    }
    if (emp.id === '00001') {
      talentPoolBtn.style.display = '';
      talentPoolBtn.onclick = () => this.openTalentPool();
    } else {
      talentPoolBtn.style.display = 'none';
    }

    // Load model dropdown / API key section based on provider
    this._loadModelOrApiKeySection(emp.id);

    // Fetch and render agent task board + logs + crons
    this._taskBoardFilter = '';
    this._fetchTaskBoard(emp.id);
    this._fetchExecutionLogs(emp.id);
    this._fetchProgressLog(emp.id);
    this._fetchCronList(emp.id);
    this._fetchEmployeeProjects(emp.id);

    modal.classList.remove('hidden');
  }

  closeEmployeeDetail() {
    this.viewingEmployeeId = null;
    if (this._empXterm) { this._empXterm.dispose(); this._empXterm = null; }
    if (this._empProgressXterm) { this._empProgressXterm.dispose(); this._empProgressXterm = null; }
    document.getElementById('employee-modal').classList.add('hidden');
  }

  _confirmFireEmployee(emp) {
    const reason = prompt(
      `确定要辞退 ${emp.name}（${emp.nickname}）吗？\n\n请输入原因（点取消则放弃操作）：`,
      'CEO decision'
    );
    if (reason === null) return; // user cancelled

    if (!confirm(`要解雇 ${emp.name} 吗？\n原因：${reason}\n\n此操作不可恢复。`)) {
      return;
    }

    fetch(`/api/employee/${emp.id}/fire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: reason || 'CEO decision' }),
    })
      .then(r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then(data => {
        if (data.error) {
          this._showToast(`Cannot dismiss: ${data.error}`, 'error');
        } else {
          this.closeEmployeeDetail();
          this.addLog(`已辞退 ${data.name}（${data.nickname}） — ${data.reason}`);
          this.fetchState();
        }
      })
      .catch(err => {
        console.error('解雇员工出错：', err);
        this._showToast('解雇员工失败', 'error');
      });
  }

  async _fetchTaskBoard(empId, status) {
    try {
      const filter = status || this._taskBoardFilter || '';
      const qs = filter ? `?status=${filter}` : '';
      const resp = await fetch(`/api/employee/${empId}/taskboard${qs}`);
      const data = await resp.json();
      this._renderTaskBoard(data.tasks || [], data.counts || {});
    } catch (err) {
      console.error('任务看板获取失败：', err);
    }
  }

  async _fetchExecutionLogs(empId) {
    this._logFetchInFlight = true;
    try {
      const resp = await fetch(`/api/employee/${empId}/logs?tail=100`);
      const data = await resp.json();
      const el = document.getElementById('emp-detail-logs');
      if (data.logs && data.logs.length > 0) {
        if (!this._empXterm) {
          el.innerHTML = '';
          this._empXterm = new XTermLog(el, { fontSize: 11 });
        }
        this._empXterm.renderLogs(data.logs);
      } else {
        el.innerHTML = '<span class="empty-hint">暂无日志</span>';
      }
    } catch (err) {
      console.error('执行日志获取失败：', err);
    } finally {
      this._logFetchInFlight = false;
    }
  }

  async _fetchProgressLog(empId) {
    try {
      const resp = await fetch(`/api/employee/${empId}/progress-log?limit=30`);
      const data = await resp.json();
      const entries = data.entries || [];
      const el = document.getElementById('emp-detail-progress');
      if (!el) return;

      if (entries.length > 0 && typeof XTermLog !== 'undefined') {
        if (!this._empProgressXterm) {
          el.innerHTML = '';
          this._empProgressXterm = new XTermLog(el, { fontSize: 10 });
        }
        this._empProgressXterm.clear();
        this._empProgressXterm.writeln(`${ANSI.dim}── Work History (completed task summaries) ──${ANSI.reset}`);
        for (const e of entries) {
          const ts = e.timestamp ? e.timestamp.substring(5, 16).replace('T', ' ') : '';
          const content = e.content || '';
          if (content.startsWith('Completed:')) {
            this._empProgressXterm.writeln(`${ANSI.gray}${ts}${ANSI.reset} ${ANSI.green}${content}${ANSI.reset}`);
          } else {
            this._empProgressXterm.writeln(`${ANSI.gray}${ts}${ANSI.reset} ${content}`);
          }
        }
      } else {
        el.innerHTML = '<span class="empty-hint">暂无工作记录</span>';
      }
    } catch (err) {
      console.error('Progress log fetch error:', err);
    }
  }

  _renderTaskBoard(tasks, counts) {
    const el = document.getElementById('emp-detail-taskboard');
    const empId = this.viewingEmployeeId;
    const cur = this._taskBoardFilter || '';

    let tabs = '';
    if (counts && counts.total > 0) {
      const btn = (label, val, cnt) => {
        const active = cur === val ? 'font-weight:bold;border-bottom:2px solid #4af' : '';
        return `<button onclick="app._taskBoardFilter='${val}';app._fetchTaskBoard('${empId}','${val}')" style="background:transparent;color:#ccc;border:none;cursor:pointer;padding:2px 6px;font-size:10px;${active}">${label}(${cnt})</button>`;
      };
      tabs = `<div style="display:flex;gap:2px;margin-bottom:4px;border-bottom:1px solid #333;padding-bottom:2px">
        ${btn('All','',counts.total)}${btn('在职','active',counts.active)}${btn('Done','completed',counts.completed)}${counts.failed ? btn('失败','failed',counts.failed) : ''}
      </div>`;
    }

    if (!tasks || tasks.length === 0) {
      el.innerHTML = tabs + '<span class="empty-hint">暂无任务</span>';
      return;
    }

    let html = tabs;
    for (const task of tasks) {
      const statusCls = task.status.replace('_', '-');
      html += `<div class="emp-taskboard-item ${statusCls}" data-task-id="${task.id}">`;
      html += `<div class="emp-taskboard-status" style="display:flex;justify-content:space-between;align-items:center;">`;
      html += `<span>${task.status}</span>`;
      if (task.status === 'pending' || task.status === 'processing') {
        html += `<button class="emp-task-cancel-btn" onclick="window._abortAgentTask('${empId}','${task.id}')">CANCEL</button>`;
      }
      html += `</div>`;
      html += `<div class="emp-taskboard-desc">${this._escHtml(task.description_preview || task.description || '')}</div>`;
      if (task.result) {
        html += `<div class="emp-taskboard-result">${this._escHtml(task.result)}</div>`;
      }
      if (task.cost_usd > 0) {
        html += `<div class="emp-taskboard-cost">$${task.cost_usd.toFixed(4)}</div>`;
      }
      html += '</div>';
    }
    el.innerHTML = html;
  }

  _updateTaskBoardCard(task) {
    // In-place update of a single task card in the taskboard.
    // If the task matches the current filter, re-render the full board
    // with the updated task merged in. This avoids a REST round-trip.
    const el = document.getElementById('emp-detail-taskboard');
    if (!el) return;
    // Find existing card for this task and update it, or do a full re-fetch
    // if it's a new task (not yet in the board).
    const existing = el.querySelector(`.emp-taskboard-item[data-task-id="${task.id}"]`);
    if (existing) {
      // Update status + result in-place
      const statusEl = existing.querySelector('.emp-taskboard-status span');
      if (statusEl) statusEl.textContent = task.status;
      existing.className = `emp-taskboard-item ${(task.status || '').replace('_', '-')}`;
      const descEl = existing.querySelector('.emp-taskboard-desc');
      if (descEl) descEl.textContent = task.description_preview || task.description || '';
      const resultEl = existing.querySelector('.emp-taskboard-result');
      if (task.result) {
        if (resultEl) {
          resultEl.textContent = task.result;
        } else {
          const div = document.createElement('div');
          div.className = 'emp-taskboard-result';
          div.textContent = task.result;
          existing.appendChild(div);
        }
      }
    } else {
      // New task not in DOM — full refresh needed (one-time)
      this._fetchTaskBoard(this.viewingEmployeeId);
    }
  }

  // _renderExecutionLogs removed — all rendering via XTermLog


  // ===== Trace Viewer =====

  openTraceViewer(projectId, projectName) {
    const modal = document.getElementById('trace-modal');
    const titleEl = document.getElementById('trace-modal-title');
    const metaEl = document.getElementById('trace-modal-meta');
    const feedPanel = document.getElementById('trace-feed-panel');

    titleEl.textContent = `\u2588\u2588 ${(projectName || projectId).toUpperCase()} `;
    metaEl.textContent = '加载中…';
    feedPanel.innerHTML = '';

    // Dispose previous xterm instance
    if (this._traceXterm) { this._traceXterm.dispose(); this._traceXterm = null; }

    modal.classList.remove('hidden');

    const xterm = new XTermLog(feedPanel, { fontSize: 11 });
    this._traceXterm = xterm;
    xterm.writeln(`${ANSI.gray}Loading trace...${ANSI.reset}`);

    fetch(`/api/projects/${projectId}/tree`)
      .then(async r => {
        if (!r.ok) {
          // 404 = no task tree yet (e.g. a product in planning has no project tree)
          throw new Error(r.status === 404
            ? 'No execution trace (task tree) for this project yet.'
            : `Failed to load trace (HTTP ${r.status})`);
        }
        return r.json();
      })
      .then(async data => {
        const nodes = {};
        for (const n of (data.nodes || [])) nodes[n.id] = n;
        await traceLoadAllNodeLogs(nodes);
        xterm.clear();
        xterm.renderTraceFeed(nodes, data.root_id);
        metaEl.textContent = `${Object.keys(nodes).length} 个节点`;
      })
      .catch(e => {
        xterm.writeln(`${ANSI.red}${e.message}${ANSI.reset}`);
      });
  }

  // ===== Cron Management =====

  async _fetchCronList(empId) {
    try {
      const resp = await fetch(`/api/automations/${empId}`);
      const data = await resp.json();
      const crons = data.crons || [];
      const section = document.getElementById('emp-detail-cron-section');
      const container = document.getElementById('emp-detail-crons');
      if (!section || !container) return;

      section.style.display = '';
      if (crons.length === 0) {
        container.innerHTML = '<span class="empty-hint">暂无定时任务</span>';
        const stopAllBtn = document.getElementById('emp-cron-stop-all-btn');
        if (stopAllBtn) stopAllBtn.style.display = 'none';
        return;
      }
      container.innerHTML = '';

      // Show/hide "Stop All" button
      const stopAllBtn = document.getElementById('emp-cron-stop-all-btn');
      if (stopAllBtn) {
        if (crons.length >= 2) {
          stopAllBtn.style.display = '';
          stopAllBtn.onclick = () => this._stopAllCrons(empId);
        } else {
          stopAllBtn.style.display = 'none';
        }
      }

      for (const cron of crons) {
        const item = document.createElement('div');
        item.className = 'emp-cron-item';

        const statusDot = cron.running
          ? '<span class="cron-status-dot running"></span>'
          : '<span class="cron-status-dot stopped"></span>';

        const info = document.createElement('div');
        info.className = 'emp-cron-info';
        const taskCount = (cron.dispatched_task_ids || []).length;
        const taskCountHtml = taskCount > 0
          ? `<span class="cron-task-count">${taskCount} tasks</span>`
          : '';
        info.innerHTML = `
          ${statusDot}
          <span class="cron-name">${this._escapeHtml(cron.name)}</span>
          <span class="cron-interval">${this._escapeHtml(cron.interval)}</span>
          ${taskCountHtml}
        `;

        const desc = document.createElement('div');
        desc.className = 'emp-cron-desc';
        desc.textContent = cron.task_description || '';

        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'emp-cron-cancel-btn';
        cancelBtn.textContent = '停止';
        cancelBtn.onclick = () => this._cancelCron(empId, cron.name);

        item.appendChild(info);
        item.appendChild(desc);
        item.appendChild(cancelBtn);
        container.appendChild(item);
      }
    } catch (err) {
      console.error('Failed to fetch cron list:', err);
    }
  }

  async _cancelCron(empId, cronName) {
    if (!confirm(`Stop scheduled job "${cronName}"? Its pending tasks will also be cancelled.`)) return;
    try {
      const resp = await fetch(`/api/automations/${empId}/cron/${encodeURIComponent(cronName)}/stop`, {
        method: 'POST',
      });
      const data = await resp.json();
      if (data.status === 'ok') {
        this._fetchCronList(empId);
      } else {
        this._showToast(data.detail || data.message || 'Failed to stop cron', 'error');
      }
    } catch (err) {
      console.error('Failed to cancel cron:', err);
      this._showToast('Failed to stop cron job', 'error');
    }
  }

  async _stopAllCrons(empId) {
    if (!confirm('Stop ALL scheduled jobs for this employee?')) return;
    try {
      const resp = await fetch(`/api/automations/${empId}/crons/stop-all`, {
        method: 'POST',
      });
      const data = await resp.json();
      if (data.status === 'ok') {
        this._fetchCronList(empId);
      } else {
        this._showToast(data.detail || data.message || 'Failed to stop all crons', 'error');
      }
    } catch (err) {
      console.error('Failed to stop all crons:', err);
      this._showToast('Failed to stop all cron jobs', 'error');
    }
  }

  // ===== Employee Project History =====

  _fetchEmployeeProjects(employeeId) {
    const container = document.getElementById('emp-detail-projects');
    if (!container) return;
    container.innerHTML = '<span class="empty-hint">加载中…</span>';

    fetch(`/api/employees/${employeeId}/projects`)
      .then(r => r.json())
      .then(projects => {
        if (!projects || projects.length === 0) {
          container.innerHTML = '<span class="empty-hint">暂无项目历史</span>';
          return;
        }
        let html = '';
        projects.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
        for (const p of projects) {
          const statusCls = p.status === 'completed' ? 'pixel-green' : 'pixel-yellow';
          html += `<div class="emp-project-item" data-project-id="${this._escHtml(p.project_id)}">`;
          html += `<div class="emp-project-task">${this._escHtml(p.task || p.project_id)}</div>`;
          html += `<div class="emp-project-meta">`;
          html += `<span class="emp-project-role">${this._escHtml(p.role_in_project)}</span>`;
          html += `<span style="color:var(--${statusCls});">${this._escHtml(p.status)}</span>`;
          html += `</div></div>`;
        }
        container.innerHTML = html;

        container.querySelectorAll('.emp-project-item').forEach(el => {
          el.addEventListener('click', () => {
            const pid = el.dataset.projectId;
            this._showRetroPopup(employeeId, pid);
          });
        });
      })
      .catch(err => {
        console.error('[loadProjectList] failed:', err);
        container.innerHTML = '<span class="empty-hint">加载失败</span>';
      });
  }

  _openProjectFromId(projectId) {
    this._loadIterationDetail(projectId, projectId);
    const detailEl = document.getElementById('project-detail');
    if (detailEl) detailEl.classList.remove('hidden');
  }

  async _showRetroPopup(employeeId, projectId) {
    try {
      const resp = await fetch(`/api/employees/${employeeId}/projects/${projectId}/retrospective`);
      const data = await resp.json();

      let html = '';

      if (data.self_evaluation) {
        html += `<div class="retro-section"><h4>自我评价</h4><p>${this._escHtml(data.self_evaluation)}</p></div>`;
      }
      if (data.feedback) {
        html += `<div class="retro-section"><h4>Feedback</h4><p>${this._escHtml(data.feedback)}</p></div>`;
      }
      if (data.senior_reviews && data.senior_reviews.length > 0) {
        html += '<div class="retro-section"><h4>上级评审</h4>';
        for (const sr of data.senior_reviews) {
          html += `<p><strong>${this._escHtml(sr.reviewer)}:</strong> ${this._escHtml(sr.review)}</p>`;
        }
        html += '</div>';
      }
      if (data.hr_improvements && data.hr_improvements.length > 0) {
        html += '<div class="retro-section"><h4>Improvements</h4>';
        for (const item of data.hr_improvements) {
          html += `<p>${this._escHtml(item)}</p>`;
        }
        html += '</div>';
      }

      if (!html) {
        html = '<p class="empty-hint">这个项目还没有复盘数据。</p>';
      }

      this.openPopup({
        title: '项目复盘',
        type: 'info',
      });

      const body = document.getElementById('generic-popup-body');
      body.innerHTML = html;
    } catch (err) {
      console.error('[showRetroPopup] failed:', err);
      this.openPopup({ title: '出错', message: 'Failed to load retrospective data.' });
    }
  }

  // ===== Code Update Banner =====

  async _loadWorkspaceFiles(containerId, listUrl, title, fileBaseUrl, downloadUrl, isProject = false) {
    const container = document.getElementById(containerId);
    if (!container) return;

    try {
      const resp = await fetch(listUrl);
      const data = await resp.json();
      const files = isProject ? (data.files || []) : (data.files || []);
      if (!files.length) {
        container.innerHTML = '';
        return;
      }

      let html = `<div style="border:1px solid #333;border-radius:3px;padding:6px;">`;
      html += `<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">`;
      html += `<span style="font-size:7px;font-weight:bold;color:var(--accent,#4fc3f7);">📁 ${this._escHtml(title)} (${files.length})</span>`;
      html += `<a href="${downloadUrl}" style="font-size:6px;color:#4fc3f7;text-decoration:underline;cursor:pointer;">⬇ ZIP</a>`;
      html += `</div>`;

      for (const f of files) {
        const fname = f.name || f;
        const fpath = f.path || f;
        const isDir = f.is_dir || false;
        const size = f.size != null ? this._formatFileSize(f.size) : '';

        if (isDir) {
          html += `<div style="padding:2px 4px;color:#888;">📂 ${this._escHtml(fname)}/</div>`;
        } else {
          const viewUrl = `${fileBaseUrl}/${encodeURIComponent(fpath)}`;
          html += `<div style="padding:2px 4px;display:flex;justify-content:space-between;align-items:center;">`;
          html += `<span style="cursor:pointer;color:#e0e0e0;text-decoration:underline;" onclick="window._ceoViewFile('${this._escHtml(viewUrl)}','${this._escHtml(fname)}')">${this._escHtml(fname)}</span>`;
          html += `<span style="color:#666;font-size:6px;">${size}</span>`;
          html += `</div>`;
        }
      }
      html += `</div>`;
      container.innerHTML = html;
    } catch (err) {
      console.error('Failed to load workspace files:', err);
    }
  }

  _formatFileSize(bytes) {
    if (bytes < 1024) return bytes + 'B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + 'KB';
    return (bytes / (1024 * 1024)).toFixed(1) + 'MB';
  }

  _showCodeUpdateBanner(count, files) {
    const banner = document.getElementById('code-update-banner');
    const textEl = document.getElementById('code-update-text');
    const shortFiles = (files || []).map(f => f.split('/').slice(-2).join('/'));
    textEl.textContent = `🔄 后端有 ${count} 个文件变更：${shortFiles.slice(0, 3).join('、')}${count > 3 ? '…' : ''}`;
    banner.classList.remove('hidden');
  }

  _showRestartBanner(message) {
    const banner = document.getElementById('code-update-banner');
    const textEl = document.getElementById('code-update-text');
    const applyBtn = document.getElementById('code-update-apply-btn');
    textEl.textContent = `⏳ ${message}`;
    applyBtn.textContent = '等待中…';
    applyBtn.disabled = true;
    banner.classList.remove('hidden');
  }

  _escHtml(str) {
    const div = document.createElement('div');
    div.textContent = String(str ?? '');
    return div.innerHTML;
  }

  _sortProjectsNewestFirst(projects) {
    return projects.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
  }

  // ===== CEO Terminal (two-column: project list + xterm conversation) ===== //

  _EA_CHAT = '_ea_chat';  // Reserved sentinel — not a real project ID
  _currentCeoProject = null;  // Currently selected project_id (session-level, e.g. "proj/iter_001")

  async _initCeoTerminal() {
    const messagesContainer = document.getElementById('ceo-conv-messages');
    if (!messagesContainer) return;

    this._ceoTerm = new CeoTerminal(messagesContainer);

    // Wire Chat button — switches to EA default chat
    document.getElementById('ceo-chat-btn')?.addEventListener('click', () => {
      this._openEaChat();
    });

    // Wire project list toggle
    const toggle = document.getElementById('ceo-list-toggle');
    const projectList = document.getElementById('ceo-project-list');
    toggle?.addEventListener('click', () => {
      const collapsed = projectList.classList.toggle('collapsed');
      toggle.textContent = collapsed ? '▶' : '◀';
      setTimeout(() => this._ceoTerm?._fit(), 200);
    });

    // Wire 1-on-1 section collapsible toggle
    document.getElementById('ceo-oneonone-toggle')?.addEventListener('click', () => {
      const items = document.getElementById('ceo-oneonone-items');
      const arrow = document.querySelector('#ceo-oneonone-toggle .ceo-section-arrow');
      items?.classList.toggle('collapsed');
      if (arrow) arrow.textContent = items.classList.contains('collapsed') ? '\u25B6' : '\u25BC';
    });

    // 「已关闭」工作区：默认收起，点开才显示；点条目重新打开
    document.getElementById('ceo-closed-toggle')?.addEventListener('click', () => {
      const items = document.getElementById('ceo-closed-items');
      const arrow = document.querySelector('#ceo-closed-toggle .ceo-section-arrow');
      if (!items) return;
      const shown = items.classList.toggle('hidden');
      if (arrow) arrow.textContent = shown ? '\u25B8' : '\u25BE';
    });

    // Wire HTML input
    const input = document.getElementById('ceo-conv-input');
    this._inputHistory = JSON.parse(localStorage.getItem('ceo-input-history') || '[]');
    this._inputHistoryIdx = this._inputHistory.length;
    const doSend = async () => {
      const text = (input?.value || '').trim();
      const hasPendingFiles = (this._ceoPendingFiles || []).length > 0;
      if (!text && !hasPendingFiles) return;

      // Show typing indicator while waiting for agent response
      this._showCeoTyping();

      // Execute slash command if input starts with /command (slash actions
      // pick up pending files via _attachPendingFilesToFormData when needed).
      if (text.startsWith('/')) {
        const cmdText = text.split(' ')[0].toLowerCase();
        const argText = text.slice(cmdText.length).trim();
        const match = this._slashCommands.find(c => c.cmd === cmdText);
        if (match) {
          input.value = '';
          const slashMenu = document.getElementById('ceo-slash-menu');
          slashMenu?.classList.add('hidden');
          match.action(argText);
          return;
        }
      }

      // Save to input history (only when there is actual text)
      if (text && (!this._inputHistory.length || this._inputHistory[this._inputHistory.length - 1] !== text)) {
        this._inputHistory.push(text);
        if (this._inputHistory.length > 100) this._inputHistory.shift();
        localStorage.setItem('ceo-input-history', JSON.stringify(this._inputHistory));
      }
      this._inputHistoryIdx = this._inputHistory.length;
      input.value = '';

      // Snapshot pending files for this send (display chip + dispatch)
      const pendingFiles = this._ceoPendingFiles || [];
      const fileNames = pendingFiles.map(f => f.name);

      // Show CEO message immediately in terminal
      const displayText = text || '(attachment)';
      this._ceoTerm?.appendCeoMessage(displayText);
      if (fileNames.length) {
        this._ceoTerm?.appendMessage({
          role: 'system',
          text: `\u{1F4CE} ${fileNames.join(', ')}`,
          source: 'upload',
        });
      }

      // /iter mode: create new iteration on pending project
      if (this._pendingIterProject) {
        const pid = this._pendingIterProject;
        this._pendingIterProject = null;
        if (input) input.placeholder = '$ 输入消息，/ 查看命令（回车发送）';
        try {
          const formData = new FormData();
          formData.append('task', text);
          formData.append('project_id', pid.split('/')[0]);
          formData.append('mode', 'standard');
          const productId = document.getElementById('ceo-product-select')?.value || '';
          if (productId) formData.append('product_id', productId);
          this._attachPendingFilesToFormData(formData);
          await fetch('/api/ceo/task', { method: 'POST', body: formData });
          await this._refreshCeoProjectList();
          this._ceoTerm?.appendMessage({ role: 'system', text: '已创建新迭代。', source: 'system' });
        } catch (e) { console.error('Failed to create iteration:', e); }
        input?.focus();
        return;
      }

      // Meeting mode: send via meeting/chat API (no attachment support yet)
      if (this._currentConvType === 'meeting') {
        try {
          const res = await fetch('/api/meeting/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: text }),
          }).then(r => r.json());

          if (res.error) {
            this._ceoTerm?.appendMessage({ role: 'system', text: `错误：${res.error}`, source: 'system' });
          } else if (res.responses) {
            for (const r of res.responses) {
              const display = r.nickname || r.name || 'Employee';
              this._ceoTerm?.appendMessage({ role: 'system', text: r.message, source: display });
            }
            if (res.responses.length === 0 && this._currentMeetingType === 'discussion') {
              this._ceoTerm?.appendMessage({ role: 'system', text: '没有人要发言了。可以再发一条消息，或者输入 /end 结束。', source: 'system' });
            }
          }
        } catch (e) {
          this._ceoTerm?.appendMessage({ role: 'system', text: `会议出错：${e.message}`, source: 'system' });
        }
        input?.focus();
        return;
      }

      // 1-on-1 / product planning mode: send via conversation API.
      // Product planning shares the conversation transport; without this
      // a CEO reply falls through to the task-creation fallback below.
      if ((this._currentConvType === 'oneonone' || this._currentConvType === 'product') && this._currentConvId) {
        try {
          const uploaded = await this._uploadCeoPendingFiles();
          await fetch(`/api/conversation/${this._currentConvId}/message`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              text: text || '(attachment)',
              attachments: uploaded.map(a => a.path),
            }),
          });
        } catch (e) { console.error('Failed to send 1-on-1 message:', e); }
        input?.focus();
        return;
      }

      if (this._currentCeoProject === this._EA_CHAT && this._eaChatConvId) {
        // EA Chat: send as conversation message — EA decides whether to create project
        try {
          const uploaded = await this._uploadCeoPendingFiles();
          await fetch(`/api/conversation/${this._eaChatConvId}/message`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              text: text || '(attachment)',
              attachments: uploaded.map(a => a.path),
            }),
          });
          // EA response arrives via WebSocket conversation_message event
        } catch (e) { console.error('Failed to send EA chat message:', e); }
      } else if (!this._currentCeoProject) {
        // No project selected and no EA chat — fallback to task creation
        const mode = this._pendingSimpleMode ? 'simple' : 'standard';
        this._pendingSimpleMode = false;

        // === 需求澄清拦截 ===
        // 普通人不会写需求模板。这里先判断这句话够不够清楚：
        //   - 够清楚 → 直接提交（行为与原来完全一致）
        //   - 不够 → 弹出选择题，用户点几下补全后再提交
        // 任何异常（接口挂了/超时）都直接放行，绝不能因为澄清失败卡住提交。
        let finalTask = text;
        try {
          const clarify = await fetch('/api/intake/clarify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ task: text }),
          }).then(r => r.json());

          if (clarify && clarify.questions && clarify.questions.length) {
            const composed = await this._askIntakeQuestions(text, clarify);
            if (composed === null) {
              // 用户取消 → 什么都不提交
              input?.focus();
              return;
            }
            finalTask = composed;
            this._ceoTerm?.appendMessage({
              role: 'system',
              text: '已补充需求细节，开始执行。',
              source: 'system',
            });
          }
        } catch (e) {
          console.warn('[intake] clarify skipped:', e);
        }

        try {
          const formData = new FormData();
          formData.append('task', finalTask);
          formData.append('mode', mode);
          const productId2 = document.getElementById('ceo-product-select')?.value || '';
          if (productId2) formData.append('product_id', productId2);
          this._attachPendingFilesToFormData(formData);
          await fetch('/api/ceo/task', { method: 'POST', body: formData });
          await this._refreshCeoProjectList();
        } catch (e) { console.error('Failed to submit task:', e); }
      } else {
        try {
          const projectId = this._currentCeoProject.split('/')[0];
          const uploaded = await this._uploadCeoPendingFiles(projectId);
          const resp = await fetch(`/api/ceo/sessions/${encodeURIComponent(this._currentCeoProject)}/message`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              text: text || '(attachment)',
              attachments: uploaded.map(a => a.path),
            }),
          });
          // 后端识别出「以后都…/别…/记住…」这类长期要求时，会顺手写进长期记忆
          try {
            const data = await resp.json();
            const saved = data?.memory_saved;
            if (saved?.scope) {
              const label = saved.scope === 'user' ? '用户偏好（跨项目生效）' : '当前项目记忆';
              this._showToast(`🧠 已记进长期记忆：${label}`, 'info', 5000);
            }
          } catch (e) { /* 响应不是 JSON 时忽略 */ }
          await this._refreshCeoProjectList();
        } catch (e) { console.error('Failed to send:', e); }
      }

      input?.focus();
    };

    input?.addEventListener('keydown', (e) => {
      const slashMenu = document.getElementById('ceo-slash-menu');
      const menuVisible = slashMenu && !slashMenu.classList.contains('hidden');

      // Tab: autocomplete selected slash command into input (fallback to first item)
      if (e.key === 'Tab' && menuVisible) {
        const activeItem = slashMenu.querySelector('.slash-item.active')
                        || slashMenu.querySelector('.slash-item');
        if (activeItem) {
          e.preventDefault();
          const cmd = activeItem.querySelector('.slash-cmd')?.textContent || '';
          if (cmd) {
            input.value = cmd + ' ';
            slashMenu.classList.add('hidden');
          }
        }
        return;
      }

      // Enter: execute selected slash command or send message
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (menuVisible) {
          const activeItem = slashMenu.querySelector('.slash-item.active');
          if (activeItem) {
            activeItem.click();
            return;
          }
        }
        doSend();
        return;
      }

      // Arrow keys: navigate slash menu or input history
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (menuVisible) {
          e.preventDefault();
          this._navigateSlashMenu(e.key === 'ArrowDown' ? 1 : -1);
        } else if (this._inputHistory?.length) {
          e.preventDefault();
          if (e.key === 'ArrowUp' && this._inputHistoryIdx > 0) {
            this._inputHistoryIdx--;
            input.value = this._inputHistory[this._inputHistoryIdx];
          } else if (e.key === 'ArrowDown') {
            if (this._inputHistoryIdx < this._inputHistory.length - 1) {
              this._inputHistoryIdx++;
              input.value = this._inputHistory[this._inputHistoryIdx];
            } else {
              this._inputHistoryIdx = this._inputHistory.length;
              input.value = '';
            }
          }
        }
        return;
      }

      // Escape: close slash menu
      if (e.key === 'Escape') {
        if (menuVisible) {
          slashMenu.classList.add('hidden');
        } else if (this._pendingIterProject || this._pendingSimpleMode) {
          // Cancel pending input mode (/iter or /simple without args)
          this._pendingIterProject = null;
          this._pendingSimpleMode = false;
          input.placeholder = '$ 输入消息，/ 查看命令（回车发送）';
          this._ceoTerm?.appendMessage({ role: 'system', text: '⏹ 已取消', source: 'system' });
        } else if (this._currentConvType === 'ea_chat' && this._eaChatConvId) {
          this._cancelConversationResponse(this._eaChatConvId);
        } else if (this._currentConvType === 'oneonone' && this._currentConvId) {
          this._cancelConversationResponse(this._currentConvId);
        }
      }
    });
    input?.addEventListener('input', () => {
      this._handleSlashInput(input);
      this._handleMentionInput(input);
    });

    // File upload — files queue locally and dispatch with the next message
    this._ceoPendingFiles = this._ceoPendingFiles || [];
    const fileInput = document.getElementById('ceo-file-input');
    fileInput?.addEventListener('change', () => {
      if (!fileInput.files?.length) return;
      this._handleCeoFileSelect(fileInput.files);
      fileInput.value = '';
    });

    await this._refreshCeoProjectList();

    // Default: open EA chat
    this._openEaChat();
  }

  _eaChatConvId = null;  // Persistent conversation ID for EA chat

  async _openEaChat() {
    await this._cleanupMeetingIfActive();
    // Clear pending modes that could interfere
    this._pendingIterProject = null;
    this._pendingSimpleMode = false;
    this._currentCeoProject = this._EA_CHAT;
    this._currentConvType = 'ea_chat';
    this._currentConvId = this._eaChatConvId;
    this._currentConvEmployeeId = '00004';  // EA
    if (this._eaChatConvId) this._clearUnread(this._eaChatConvId);

    // Update active states in sidebar
    document.querySelectorAll('.ceo-proj-item').forEach(el => el.classList.remove('active'));
    document.querySelectorAll('.ceo-oneonone-item').forEach(el => el.classList.remove('active'));
    document.getElementById('ceo-chat-btn')?.classList.add('active');

    // Ensure EA chat conversation exists
    if (!this._eaChatConvId) {
      await this._ensureEaChatConversation();
    }

    // Load conversation history
    let messages = [];
    if (this._eaChatConvId) {
      try {
        const resp = await fetch(`/api/conversation/${this._eaChatConvId}/messages`);
        const data = await resp.json();
        messages = (data.messages || []).map(m => ({
          role: m.sender === 'ceo' ? 'ceo' : 'system',
          text: m.text || '',
          source: m.sender === 'ceo' ? undefined : '玲珑阁 (EA)',
        }));
      } catch (e) { console.error('EA chat history load error:', e); }
    }
    this._ceoTerm?.showChat(this._EA_CHAT, messages);
  }

  async _ensureEaChatConversation() {
    // Check localStorage for existing EA chat conv_id
    this._eaChatConvId = localStorage.getItem('ea-chat-conv-id') || null;
    if (this._eaChatConvId) {
      // Verify it still exists
      try {
        const resp = await fetch(`/api/conversation/${this._eaChatConvId}/messages`);
        if (resp.ok) {
          this._currentConvId = this._eaChatConvId;
          return;
        }
      } catch (e) { console.error('EA chat error:', e); }
      // Stale — clear and recreate
      this._eaChatConvId = null;
      localStorage.removeItem('ea-chat-conv-id');
    }

    // Create a new persistent EA chat conversation
    try {
      const resp = await fetch('/api/conversation/create', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ type: 'ea_chat', employee_id: '00004', tools_enabled: true }),
      });
      const conv = await resp.json();
      this._eaChatConvId = conv.id;
      this._currentConvId = conv.id;
      localStorage.setItem('ea-chat-conv-id', conv.id);
    } catch (e) {
      console.error('Failed to create EA chat conversation:', e);
    }
  }

  // --- Slash command menu --- //

  get _slashCommands() {
    const projName = this._currentCeoProject ? this._currentCeoProject.split('/')[0] : null;
    return [
      { cmd: '/new', desc: '新建项目（后面直接跟需求，如 /new 做个记账网页）', action: (arg) => {
        if (arg) {
          // /new 做一个网站 → create task immediately
          this._ceoTerm?.appendCeoMessage(`/new ${arg}`);
          const formData = new FormData();
          formData.append('task', arg);
          formData.append('mode', 'standard');
          this._attachPendingFilesToFormData(formData);
          fetch('/api/ceo/task', { method: 'POST', body: formData })
            .then(() => { this._refreshCeoProjectList(); this._ceoTerm?.appendMessage({ role: 'system', text: '✓ 项目已创建', source: 'system' }); })
            .catch(e => { this._ceoTerm?.appendMessage({ role: 'system', text: `✗ 失败：${e.message}`, source: 'system' }); });
        } else {
          // /new with no arg → switch to EA chat for input
          this._openEaChat();
        }
      }},
      { cmd: '/iter', desc: projName ? `在「${projName}」上开新一轮迭代（改功能/修 bug）` : '先选一个项目，再用它开新迭代', action: (arg) => {
        if (!this._currentCeoProject || this._currentCeoProject === this._EA_CHAT) {
          this._ceoTerm?.appendMessage({ role: 'system', text: '请先选择一个项目，再使用 /iter', source: 'system' });
          return;
        }
        if (arg) {
          // /iter 优化页面 → create iteration immediately
          this._ceoTerm?.appendCeoMessage(`/iter ${arg}`);
          const pid = this._currentCeoProject;
          const formData = new FormData();
          formData.append('task', arg);
          formData.append('project_id', pid.split('/')[0]);
          formData.append('mode', 'standard');
          this._attachPendingFilesToFormData(formData);
          fetch('/api/ceo/task', { method: 'POST', body: formData })
            .then(() => { this._refreshCeoProjectList(); this._ceoTerm?.appendMessage({ role: 'system', text: '✓ 已创建新迭代', source: 'system' }); })
            .catch(e => { this._ceoTerm?.appendMessage({ role: 'system', text: `✗ 失败：${e.message}`, source: 'system' }); });
        } else {
          // /iter with no arg → prompt for input
          this._pendingIterProject = this._currentCeoProject;
          this._ceoTerm?.appendMessage({ role: 'system', text: `请输入「${projName}」的迭代目标，按回车创建。`, source: 'system' });
          const input = document.getElementById('ceo-conv-input');
          if (input) input.placeholder = `$ 为 ${projName} 创建新迭代…`;
        }
      }},
      { cmd: '/end', desc: this._currentConvType === 'meeting' ? '结束当前会议' : (this._currentConvType === 'oneonone' ? '结束一对一沟通' : '当前没有进行中的会议'), action: () => {
        if (this._currentConvType === 'meeting') {
          this._endMeetingInConsole();
        } else if (this._currentConvType === 'oneonone' && this._currentConvId) {
          this._endOneononeFromTerminal();
        } else {
          this._ceoTerm?.appendMessage({ role: 'system', text: '当前没有进行中的会议或一对一沟通。', source: 'system' });
        }
      }},
      { cmd: '/simple', desc: '简单任务（快速跑一遍，不做复盘，适合小活）', action: (arg) => {
        if (arg) {
          // /simple 快速查一下 → create simple task immediately
          this._ceoTerm?.appendCeoMessage(`/simple ${arg}`);
          const formData = new FormData();
          formData.append('task', arg);
          formData.append('mode', 'simple');
          this._attachPendingFilesToFormData(formData);
          fetch('/api/ceo/task', { method: 'POST', body: formData })
            .then(() => { this._refreshCeoProjectList(); this._ceoTerm?.appendMessage({ role: 'system', text: '✓ 简单任务已创建', source: 'system' }); })
            .catch(e => { this._ceoTerm?.appendMessage({ role: 'system', text: `✗ 失败：${e.message}`, source: 'system' }); });
        } else {
          // /simple with no arg → enter simple mode
          this._pendingSimpleMode = true;
          this._currentCeoProject = null; this._currentConvId = null; this._currentConvType = null;
          this._refreshCeoProjectList();
          this._ceoTerm?.showChat(null, []);
          this._ceoTerm?.appendMessage({ role: 'system', text: '简单模式：输入任务内容，按回车提交。', source: 'system' });
          const input = document.getElementById('ceo-conv-input');
          if (input) input.placeholder = '$ 简单任务（回车提交）…';
        }
      }},
      { cmd: '/论文复现', desc: '按项目内论文（≤10篇）复现项目，参数写你的要求', action: (arg) => {
        if (!arg) {
          this._ceoTerm?.appendMessage({ role: 'system', text: '用法：/论文复现 <你的要求>，例如：/论文复现 取第一篇的backbone和第三篇的损失函数，做一个图像分类项目', source: 'system' });
          return;
        }
        const text = '【论文复现流水线·手动触发】严格按以下顺序执行：\n'
          + '1. 扫描当前项目目录内所有 PDF 论文（最多 10 篇），先列出清单；\n'
          + '2. 派给员工 00116（文献研究员·子夜）逐篇阅读，提炼每篇的模型设计、关键方法与可复用点，形成中文对比表；\n'
          + '3. 按我的要求从各论文取长补短，产出实现方案：' + arg + '\n'
          + '4. 派给全栈工程师实现；\n'
          + '5. 派给测试工程师（QA Verifier）验证。\n'
          + '未经我再次确认，不要改动其它项目。';
        const formData = new FormData();
        formData.append('task', text);
        formData.append('mode', 'standard');
        const pid = this._currentCeoProject ? this._currentCeoProject.split('/')[0] : '';
        if (pid) formData.append('project_id', pid);
        const productId = document.getElementById('ceo-product-select')?.value || '';
        if (productId) formData.append('product_id', productId);
        this._attachPendingFilesToFormData(formData);
        this._ceoTerm?.appendCeoMessage('/论文复现 ' + arg);
        fetch('/api/ceo/task', { method: 'POST', body: formData })
          .then(() => {
            this._refreshCeoProjectList();
            this._ceoTerm?.appendMessage({ role: 'system', text: '✓ 论文复现流水线已启动（仅本次任务）', source: 'system' });
          })
          .catch(e => this._ceoTerm?.appendMessage({ role: 'system', text: '✗ 启动失败：' + e.message, source: 'system' }));
      }},
      { cmd: '/review', desc: '触发季度绩效评审（HR 给全员打分）', action: () => {
        this._ceoTerm?.appendMessage({ role: 'system', text: '正在触发季度评审…', source: 'system' });
        this.logEntry('CEO', '🔄 Triggering quarterly review...', 'ceo');
        fetch('/api/hr/review', { method: 'POST' })
          .then(r => r.json())
          .then(data => {
            if (data.error) {
              this._ceoTerm?.appendMessage({ role: 'system', text: `评审失败：${data.error}`, source: 'system' });
              this.logEntry('系统', `评审失败：${data.error}`, 'system');
            } else {
              this._ceoTerm?.appendMessage({ role: 'system', text: '📋 季度评审任务已交给 HR', source: 'system' });
              this.logEntry('HR', '📋 季度评审任务已交给 HR', 'hr');
            }
          })
          .catch(e => {
            this._ceoTerm?.appendMessage({ role: 'system', text: `评审出错：${e.message}`, source: 'system' });
          });
      }},
      { cmd: '/1on1', desc: '和某位员工开一对一沟通（选人后开始）', action: () => {
        const modal = document.getElementById('oneonone-modal');
        if (modal) {
          document.getElementById('meeting-type-select').value = 'oneonone';
          document.getElementById('meeting-type-select').dispatchEvent(new Event('change'));
          modal.classList.remove('hidden');
        }
      }},
      { cmd: '/allhands', desc: '召开全员大会（CEO 训话，可带议题）', action: async (arg) => {
        await this._startMeetingInConsole('all_hands', arg);
      }},
      { cmd: '/discuss', desc: '开讨论会（员工自由发言，可带议题）', action: async (arg) => {
        await this._startMeetingInConsole('discussion', arg);
      }},
      { cmd: '/clear', desc: '清空 EA 对话记录（只清当前会话，不动项目）', action: async () => {
        if (this._currentCeoProject !== this._EA_CHAT) {
          this._ceoTerm?.appendMessage({ role: 'system', text: '/clear 只能在 EA 会话里使用。', source: 'system' });
          return;
        }
        // Clear history on disk (SSOT) for the current conversation, keeping the
        // same conv_id so a page refresh does not resurrect the old messages.
        if (!this._eaChatConvId) {
          await this._ensureEaChatConversation();
        }
        if (this._eaChatConvId) {
          try {
            await fetch(`/api/conversation/${this._eaChatConvId}/clear`, { method: 'POST' });
          } catch (e) {
            console.error('Failed to clear EA chat history:', e);
          }
        }
        this._ceoTerm?.showChat(this._EA_CHAT, []);
      }},
      { cmd: '/stop', desc: '停止当前项目的所有跑着的任务（保留产物，可随时继续）', action: async () => {
        // 两种模式：在项目会话里 → 停当前项目；在 EA 会话里 → 停全部
        const cur = this._currentCeoProject;
        const basePid = cur && cur !== this._EA_CHAT ? cur.split('/')[0] : null;
        if (basePid) {
          if (!confirm(`要停止项目「${basePid}」里所有正在跑的任务吗？\n\n产物会保留，之后可以继续。`)) return;
          try {
            const r = await fetch(`/api/task/${encodeURIComponent(basePid)}/abort`, { method: 'POST' });
            const d = await r.json();
            this._ceoTerm?.appendMessage({
              role: 'system',
              text: `■ 已停止项目 ${basePid} 的 ${d.cancelled || 0} 个任务（产物已保留）`,
              source: 'system',
            });
            this._refreshCeoProjectList();
          } catch (e) {
            this._ceoTerm?.appendMessage({ role: 'system', text: `停止失败：${e.message}`, source: 'system' });
          }
          return;
        }
        // EA 会话 → 停全部
        if (!confirm('当前没选项目。要停止「全公司」所有正在跑的任务吗？')) return;
        try {
          const r = await fetch('/api/admin/clear-tasks', { method: 'POST' });
          const d = await r.json();
          this._ceoTerm?.appendMessage({
            role: 'system',
            text: `■ 已停止全部任务（${d.cancelled || 0} 个）`,
            source: 'system',
          });
          this._refreshCeoProjectList();
        } catch (e) {
          this._ceoTerm?.appendMessage({ role: 'system', text: `停止失败：${e.message}`, source: 'system' });
        }
      }},
      { cmd: '/del', desc: '删除当前项目（连同全部产物，不可恢复，会二次确认）', action: async () => {
        const cur = this._currentCeoProject;
        const basePid = cur && cur !== this._EA_CHAT ? cur.split('/')[0] : null;
        if (!basePid) {
          this._ceoTerm?.appendMessage({
            role: 'system',
            text: '请先在左侧点选一个项目，再用 /del 删除它。',
            source: 'system',
          });
          return;
        }
        if (!confirm(`⚠ 要删除项目「${basePid}」吗？\n\n会连同全部产物、日志一起删除，不可恢复。\n如果只是想让它停下来，请用 /stop。`)) return;
        try {
          const r = await fetch(`/api/projects/${encodeURIComponent(basePid)}`, { method: 'DELETE' });
          if (!r.ok) throw new Error(`服务返回 ${r.status}`);
          const d = await r.json();
          this._ceoTerm?.appendMessage({
            role: 'system',
            text: `🗑 已删除项目 ${basePid}（顺带停止了 ${d.tasks_cancelled || 0} 个任务）`,
            source: 'system',
          });
          if (this._currentCeoProject === cur) this._currentCeoProject = null;
          this._refreshCeoProjectList();
          this.updateProjectsPanel();
          this.loadActiveProjects();
        } catch (e) {
          this._ceoTerm?.appendMessage({ role: 'system', text: `删除失败：${e.message}`, source: 'system' });
        }
      }},
    ];
  }

  _handleSlashInput(input) {
    const text = input.value;
    const menu = document.getElementById('ceo-slash-menu');
    if (!menu) return;

    if (text.startsWith('/')) {
      const query = text.toLowerCase();
      const matches = this._slashCommands.filter(c => c.cmd.startsWith(query));
      if (matches.length) {
        menu.innerHTML = matches.map((c, i) =>
          `<div class="slash-item${i === 0 ? ' active' : ''}" data-idx="${i}">` +
          `<span class="slash-cmd">${c.cmd}</span><span class="slash-desc">${c.desc}</span></div>`
        ).join('');
        menu.classList.remove('hidden');
        menu.querySelectorAll('.slash-item').forEach((el, i) => {
          el.addEventListener('click', () => {
            menu.classList.add('hidden');
            input.value = '';
            matches[i].action('');
          });
        });
        return;
      }
    }
    menu.classList.add('hidden');
  }

  _navigateSlashMenu(dir) {
    const menu = document.getElementById('ceo-slash-menu');
    if (!menu) return;
    const items = menu.querySelectorAll('.slash-item');
    if (!items.length) return;
    let idx = Array.from(items).findIndex(el => el.classList.contains('active'));
    items[idx]?.classList.remove('active');
    idx = Math.max(0, Math.min(items.length - 1, idx + dir));
    items[idx]?.classList.add('active');
  }

  // ===== DND Toggle ===== //
  _initDndToggle() {
    const dndBtn = document.getElementById('dnd-toggle-btn');
    if (!dndBtn) return;
    dndBtn.addEventListener('click', async () => {
      try {
        const resp = await fetch('/api/ceo/dnd', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({}),
        });
        const data = await resp.json();
        dndBtn.classList.toggle('active', data.dnd);
        dndBtn.title = data.dnd ? '免打扰（已开启）' : 'Do Not Disturb';
      } catch (e) { console.error('DND toggle failed:', e); }
    });
    // Load initial state
    fetch('/api/ceo/dnd').then(r => r.json()).then(data => {
      dndBtn.classList.toggle('active', data.dnd);
      if (data.dnd) dndBtn.title = '免打扰（已开启）';
    }).catch(err => console.warn('[dnd] state load failed:', err));
  }

  // ===== @Mention Autocomplete ===== //
  _handleMentionInput(inputEl) {
    const text = inputEl.value;
    const cursorPos = inputEl.selectionStart;
    const beforeCursor = text.substring(0, cursorPos);
    const atMatch = beforeCursor.match(/@(\S*)$/);
    if (atMatch) {
      const query = atMatch[1].toLowerCase();
      const employees = window.officeRenderer?.state?.employees || window.app?._lastSnapshot?.employees || [];
      const list = Array.isArray(employees) ? employees : Object.values(employees);
      const matches = list.filter(e =>
        (e.name || '').toLowerCase().includes(query) ||
        (e.nickname || '').toLowerCase().includes(query)
      ).slice(0, 6);
      if (matches.length) {
        this._showMentionDropdown(inputEl, matches, atMatch.index);
      } else {
        this._hideMentionDropdown();
      }
    } else {
      this._hideMentionDropdown();
    }
  }

  _showMentionDropdown(inputEl, matches, atIndex) {
    let menu = document.getElementById('ceo-mention-menu');
    if (!menu) {
      menu = document.createElement('div');
      menu.id = 'ceo-mention-menu';
      menu.className = 'mention-dropdown';
      inputEl.parentElement.appendChild(menu);
    }
    menu.innerHTML = matches.map((m, i) =>
      `<div class="mention-item${i === 0 ? ' active' : ''}" data-name="${this._escHtml(m.nickname || m.name)}">` +
      `<span class="mention-name">${this._escHtml(m.nickname || m.name)}</span>` +
      `<span class="mention-role">${this._escHtml(m.role || '')}</span></div>`
    ).join('');
    menu.classList.remove('hidden');

    menu.querySelectorAll('.mention-item').forEach(el => {
      el.addEventListener('click', () => {
        const name = el.dataset.name;
        const before = inputEl.value.substring(0, atIndex);
        const after = inputEl.value.substring(inputEl.selectionStart);
        inputEl.value = before + '@' + name + ' ' + after;
        inputEl.selectionStart = inputEl.selectionEnd = atIndex + name.length + 2;
        this._hideMentionDropdown();
        inputEl.focus();
      });
    });
  }

  _hideMentionDropdown() {
    const menu = document.getElementById('ceo-mention-menu');
    if (menu) menu.classList.add('hidden');
  }

  async _refreshCeoProjectList() {
    const listEl = document.getElementById('ceo-projects-section');
    if (!listEl) return;

    let sessions = [];
    try {
      const resp = await fetch('/api/ceo/sessions');
      sessions = (await resp.json()).sessions || [];
    } catch (e) {}

    // Fetch project names for display
    let projectNames = {};
    try {
      const namesResp = await fetch('/api/projects/named');
      const namesData = await namesResp.json();
      for (const p of namesData.projects || namesData || []) {
        projectNames[p.project_id || p.id] = p.name || p.project_name || '';
      }
    } catch (e) { /* ignore */ }

    listEl.innerHTML = '';

    // Update Chat button active state
    const chatBtn = document.getElementById('ceo-chat-btn');
    chatBtn?.classList.toggle('active', this._currentCeoProject === this._EA_CHAT || !this._currentCeoProject);

    for (const s of sessions) {
      // Skip EA chat session from project list (it has its own Chat button)
      if (s.project_id === this._EA_CHAT) continue;
      const item = document.createElement('div');
      const hasPending = s.has_pending;
      const isComplete = s.is_complete;
      item.className = 'ceo-proj-item' + (this._currentCeoProject === s.project_id ? ' active' : '') + (hasPending ? ' has-pending' : '');
      item.dataset.projectId = s.project_id;
      const basePid = (s.project_id || '').split('/')[0];
      const name = projectNames[basePid] || basePid;
      const display = name.length > 14 ? name.substring(0, 14) + '\u2026' : name;
      const statusIcon = isComplete ? '✅ ' : hasPending ? '<span class="ceo-proj-pending">●</span>' : '⏳ ';
      item.innerHTML = statusIcon + this._escHtml(display);
      item.addEventListener('click', () => {
        chatBtn?.classList.remove('active');
        this._selectCeoProject(s.project_id);
      });
      listEl.appendChild(item);
    }
    // Re-render badges after rebuilding the project list
    this._renderUnreadBadges();
    this._refreshClosedProjects();

    // Render actions pinned at bottom
    // Also refresh 1-on-1 list
    this._refreshOneononeList();
  }

  /** 左侧「已关闭」区：关闭的工作区只是收起来，这里给一个恢复入口。 */
  async _refreshClosedProjects() {
    const section = document.getElementById('ceo-closed-section');
    const itemsEl = document.getElementById('ceo-closed-items');
    const countEl = document.getElementById('ceo-closed-count');
    if (!section || !itemsEl) return;

    let projects = [];
    try {
      const resp = await fetch('/api/projects/closed');
      projects = (await resp.json()).projects || [];
    } catch (e) { /* 拉不到就当作没有 */ }

    if (!projects.length) {
      section.classList.add('hidden');
      itemsEl.innerHTML = '';
      return;
    }
    section.classList.remove('hidden');
    if (countEl) countEl.textContent = `(${projects.length})`;
    itemsEl.innerHTML = '';
    for (const p of projects) {
      const name = p.name || p.project_id || '';
      const display = name.length > 14 ? name.substring(0, 14) + '\u2026' : name;
      const item = document.createElement('div');
      item.className = 'ceo-proj-item ceo-proj-closed';
      item.dataset.closedProjectId = p.project_id;
      item.innerHTML = '\uD83D\uDD12 ' + this._escHtml(display);
      item.title = `已关闭：${name}\n代码和记录都还在磁盘上，点一下重新打开`;
      item.addEventListener('click', () => this._reopenWorkspace(p.project_id, name));
      itemsEl.appendChild(item);
    }
  }

  async _refreshOneononeList() {
    const container = document.getElementById('ceo-oneonone-items');
    if (!container) return;

    let convs = [];
    try {
      const resp = await fetch('/api/conversations?type=oneonone');
      convs = (await resp.json()).conversations || [];
    } catch (e) { /* ignore */ }

    // Filter to active only
    convs = convs.filter(c => c.phase === 'active');

    container.innerHTML = '';
    if (!convs.length) {
      const empty = document.createElement('div');
      empty.className = 'ceo-section-header';
      empty.style.fontStyle = 'italic';
      empty.textContent = '无活跃会话';
      container.appendChild(empty);
      return;
    }

    for (const conv of convs) {
      const item = document.createElement('div');
      const empName = this._resolveEmployeeNickname(conv.employee_id);
      item.className = 'ceo-oneonone-item' + (this._currentConvId === conv.id ? ' active' : '');
      item.dataset.convId = conv.id;
      item.textContent = empName;
      item.title = `与 ${empName} 一对一沟通`;
      item.addEventListener('click', () => this._openOneononeInTerminal(conv));
      container.appendChild(item);
    }
    // Re-render badges after rebuilding the list
    this._renderUnreadBadges();
  }

  _renderUnreadBadges() {
    // Update 1-on-1 list badges (by conv_id)
    document.querySelectorAll('[data-conv-id]').forEach(el => {
      const id = el.dataset.convId;
      const count = this._unreadCounts[id] || 0;
      let badge = el.querySelector('.unread-badge');
      if (count > 0) {
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'unread-badge';
          el.appendChild(badge);
        }
        badge.textContent = count;
      } else if (badge) {
        badge.remove();
      }
    });
    // Update project list badges (by project_id)
    document.querySelectorAll('[data-project-id]').forEach(el => {
      const pid = el.dataset.projectId;
      const count = this._unreadCounts[pid] || 0;
      let badge = el.querySelector('.unread-badge');
      if (count > 0) {
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'unread-badge';
          el.appendChild(badge);
        }
        badge.textContent = count;
      } else if (badge) {
        badge.remove();
      }
    });
  }

  _clearUnread(channelId) {
    delete this._unreadCounts[channelId];
    this._renderUnreadBadges();
  }

  async _openOneononeInTerminal(conv) {
    // Clear project selection
    this._currentCeoProject = null;
    this._currentConvId = conv.id;
    this._currentConvType = 'oneonone';
    this._currentConvEmployeeId = conv.employee_id;
    this._clearUnread(conv.id);

    // Update active states in lists
    document.querySelectorAll('.ceo-proj-item').forEach(el => el.classList.remove('active'));
    document.querySelectorAll('.ceo-oneonone-item').forEach(el => el.classList.remove('active'));
    // Find and activate this one
    const items = document.querySelectorAll('.ceo-oneonone-item');
    items.forEach(el => {
      if (el.textContent === this._resolveEmployeeName(conv.employee_id)) {
        el.classList.add('active');
      }
    });

    // Load conversation messages
    let messages = [];
    try {
      const resp = await fetch(`/api/conversation/${conv.id}/messages`);
      const data = await resp.json();
      messages = data.messages || [];
    } catch (e) {
      console.error('Failed to load conversation messages:', e);
    }

    // Convert to terminal format
    const empNick = this._resolveEmployeeNickname(conv.employee_id);
    const history = messages.map(m => ({
      role: m.sender === 'ceo' ? 'ceo' : 'system',
      text: m.text || '',
      source: m.sender === 'ceo' ? undefined : empNick,
    }));

    this._ceoTerm?.showChat(`1on1:${empNick}`, history);
  }

  async _cancelConversationResponse(convId) {
    try {
      const resp = await fetch(`/api/conversation/${convId}/cancel`, { method: 'POST' });
      const data = await resp.json();
      if (data.status === 'cancelled') {
        this._ceoTerm?.appendMessage({ role: 'system', text: '⏹ 已取消本次回复', source: 'system' });
      }
    } catch (e) {
      console.error('Failed to cancel:', e);
    }
  }

  // --- Group meetings in CEO console --- //

  _currentMeetingType = null;  // 'all_hands' or 'discussion'

  async _cleanupMeetingIfActive() {
    if (this._currentConvType === 'meeting') {
      try {
        await fetch('/api/meeting/end', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
        this.logEntry('系统', 'Meeting auto-ended (navigated away)', 'system');
      } catch (e) { console.error('Failed to auto-end meeting:', e); }
      this._currentMeetingType = null;
      this._currentConvType = null;
    }
  }

  async _startMeetingInConsole(meetingType, initialMessage) {
    this._ceoTerm?.appendMessage({ role: 'system', text: `Starting ${meetingType === 'all_hands' ? '全员大会' : '讨论'} meeting...`, source: 'system' });

    try {
      const res = await fetch('/api/meeting/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: meetingType }),
      }).then(r => r.json());

      if (res.error) {
        this._ceoTerm?.appendMessage({ role: 'system', text: `失败：${res.error}`, source: 'system' });
        return;
      }

      // Enter meeting mode
      this._currentConvType = 'meeting';
      this._currentMeetingType = meetingType;
      this._currentCeoProject = null;
      this._currentConvId = null;
      this._currentConvEmployeeId = null;
      this._pendingIterProject = null;
      this._pendingSimpleMode = false;

      const typeLabel = meetingType === 'all_hands' ? '全员大会' : '讨论';
      const participantNames = res.participants.map(p => p.nickname || p.name).join(', ');
      const history = [
        { role: 'system', text: `${typeLabel}会议已开始。参会人：${participantNames}`, source: 'system' },
        { role: 'system', text: meetingType === 'all_hands'
            ? 'All-Hands mode: send your address. Employees absorb silently.'
            : 'Discussion mode: send a message. Employees compete to respond. /end to finish.',
          source: 'system' },
      ];
      this._ceoTerm?.showChat(`meeting:${typeLabel}`, history);

      // Update sidebar
      document.querySelectorAll('.ceo-proj-item').forEach(el => el.classList.remove('active'));
      document.getElementById('ceo-chat-btn')?.classList.remove('active');

      // Send initial message if provided
      if (initialMessage) {
        this._ceoTerm?.appendCeoMessage(initialMessage);
        const chatRes = await fetch('/api/meeting/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: initialMessage }),
        }).then(r => r.json());

        if (chatRes.responses) {
          for (const r of chatRes.responses) {
            this._ceoTerm?.appendMessage({ role: 'system', text: r.message, source: r.nickname || r.name || 'Employee' });
          }
        }
      }
    } catch (e) {
      this._ceoTerm?.appendMessage({ role: 'system', text: `会议出错：${e.message}`, source: 'system' });
    }
  }

  async _endMeetingInConsole() {
    this._ceoTerm?.appendMessage({ role: 'system', text: '正在结束会议……EA 正在整理纪要…', source: 'system' });

    try {
      const data = await fetch('/api/meeting/end', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }).then(r => r.json());

      if (data.error) {
        this._ceoTerm?.appendMessage({ role: 'system', text: `错误：${data.error}`, source: 'system' });
      } else {
        if (data.summary) {
          this._ceoTerm?.appendMessage({ role: 'system', text: `纪要：${data.summary}`, source: 'EA' });
        }
        if (data.action_items?.length) {
          this._ceoTerm?.appendMessage({ role: 'system', text: `待办事项：${data.action_items.join('、')}`, source: 'EA' });
        }
        this._ceoTerm?.appendMessage({ role: 'system', text: '✓ 会议已结束', source: 'system' });
        this.logEntry('CEO', `🎓 ${this._currentMeetingType === 'all_hands' ? '全员大会' : '讨论'} meeting ended`, 'guidance');
      }
    } catch (e) {
      this._ceoTerm?.appendMessage({ role: 'system', text: `错误：${e.message}`, source: 'system' });
    }

    // Exit meeting mode → return to EA chat
    this._currentConvType = null;
    this._currentMeetingType = null;
    await this._openEaChat();
  }

  async _endOneononeFromTerminal() {
    const convId = this._currentConvId;
    if (!convId) return;

    this._ceoTerm?.appendMessage({ role: 'system', text: '正在结束一对一…员工在复盘对话…', source: 'system' });
    this.logEntry('系统', '正在结束一对一…员工在复盘对话…', 'system');

    try {
      const resp = await fetch(`/api/conversation/${convId}/close?wait_hooks=true`, {
        method: 'POST',
      }).then(r => r.json()).catch(() => ({}));

      if (resp.hook_result) {
        const hr = resp.hook_result;
        const empName = this._resolveEmployeeNickname(resp.employee_id || this._currentConvEmployeeId || '');
        if (hr.principles_updated) {
          this._ceoTerm?.appendMessage({ role: 'system', text: `${empName} 已根据会议内容更新了工作准则。`, source: 'system' });
          this.logEntry('系统', `${empName} 已根据会议内容更新了工作准则。`, 'system');
        }
        if (hr.note_saved) {
          this._ceoTerm?.appendMessage({ role: 'system', text: `一对一记录已存入 ${empName} 的指导档案。`, source: 'system' });
          this.logEntry('系统', `一对一记录已存入 ${empName} 的指导档案。`, 'system');
        }
        if (!hr.principles_updated && !hr.note_saved) {
          this._ceoTerm?.appendMessage({ role: 'system', text: `一对一沟通已结束（本次未生成复盘）。`, source: 'system' });
        }
      } else {
        this._ceoTerm?.appendMessage({ role: 'system', text: '一对一沟通已结束。', source: 'system' });
      }
    } catch (e) {
      this._ceoTerm?.appendMessage({ role: 'system', text: `结束一对一沟通失败：${e.message}`, source: 'system' });
    }

    // Clear 1-on-1 state
    this._currentConvId = null;
    this._currentConvType = null;
    this._currentConvEmployeeId = null;
    this._refreshCeoProjectList();
  }

  async _selectCeoProject(projectId) {
    await this._cleanupMeetingIfActive();
    this._currentCeoProject = projectId;
    this._currentConvId = null;
    this._currentConvType = null;
    this._currentConvEmployeeId = null;
    if (projectId) this._clearUnread(projectId);
    this._refreshCeoProjectList();
    // 同步右侧实时工作区面板：换项目就换文件列表
    this._wsProjectId = (projectId && projectId !== this._EA_CHAT) ? projectId : null;
    if (this._wsProjectId) {
      try { localStorage.setItem('omc_last_project_id', this._wsProjectId); } catch (e) { /* 忽略 */ }
    }
    this._flowEnriched = null;  // 换项目清空流程图增强缓存
    this._wsProjectDir = '';
    this._wsCurrentFile = '';
    this._wsRecent = [];
    this._wsRefresh();

    if (!projectId) {
      this._ceoTerm?.showChat(null, []);
      return;
    }

    // 打开已有项目：自动完善流程图逻辑并保存（后端幂等，缓存新鲜不重复烧 token）
    this._autoEnrichFlowGraph(projectId);

    try {
      const resp = await fetch(`/api/ceo/sessions/${encodeURIComponent(projectId)}?include_tools=true`);
      if (!resp.ok) {
        this._ceoTerm?.showChat(projectId, []);
        return;
      }
      const data = await resp.json();
      this._ceoTerm?.showChat(projectId, data.history || []);
    } catch (e) {
      this._ceoTerm?.showChat(projectId, []);
    }
  }

  async _loadModelOrApiKeySection(empId) {
    const container = document.getElementById('emp-settings-container');
    container.innerHTML = '<div style="color:var(--text-dim);font-size:6px;padding:4px;">正在加载设置…</div>';

    try {
      const empResp = await fetch(`/api/employee/${empId}?_t=${Date.now()}`).then(r => r.json());
      const manifest = empResp.manifest;

      if (empResp.hosting === 'self') {
        // Claude Session — show login status instead of model picker
        container.innerHTML = '';
        this._renderSelfHostedSection(empId, empResp, container);
      } else if (manifest && manifest.settings && manifest.settings.sections) {
        container.innerHTML = '';
        // Founding employee notice
        if (empResp.level >= 4) {
          const notice = document.createElement('div');
          notice.style.cssText = 'font-size:5px;color:var(--pixel-yellow);padding:2px 4px;margin-bottom:3px;opacity:0.7;';
          notice.textContent = '⚠ 修改设置会触发服务重启，请在没有任务运行时操作。';
          container.appendChild(notice);
        }
        // Deduplicate sections by id (first occurrence wins)
        const seenIds = new Set();
        const dedupSections = [];
        for (const s of manifest.settings.sections) {
          if (s.id && seenIds.has(s.id)) continue;
          if (s.id) seenIds.add(s.id);
          dedupSections.push(s);
        }
        for (const section of dedupSections) {
          const sectionEl = document.createElement('div');
          sectionEl.className = 'emp-settings-section';
          if (section.title) {
            sectionEl.innerHTML = `<div class="emp-settings-title">${this._escHtml(section.title)}</div>`;
          }
          for (const field of section.fields) {
            const fieldEl = this._renderManifestField(field, empResp, empId);
            sectionEl.appendChild(fieldEl);
          }
          container.appendChild(sectionEl);
        }
        // Add a save button
        const saveRow = document.createElement('div');
        saveRow.style.cssText = 'display:flex;gap:4px;margin-top:4px;';
        saveRow.innerHTML = '<button class="pixel-btn small" id="emp-manifest-save-btn">保存</button>';
        container.appendChild(saveRow);
        document.getElementById('emp-manifest-save-btn').addEventListener('click', () => this._saveManifestSettings(empId));
      } else {
        // No manifest — fallback to simple model dropdown
        container.innerHTML = '';
        this._renderFallbackModelSection(empId, empResp, container);
      }
    } catch (err) {
      console.error('Failed to load employee settings:', err);
      container.innerHTML = '<div style="color:var(--pixel-red);font-size:6px;">加载失败</div>';
    }
  }

  _renderManifestField(field, empData, empId) {
    const row = document.createElement('div');
    row.className = 'emp-settings-field';
    row.style.cssText = 'display:flex;align-items:center;gap:4px;width:100%;margin:2px 0;';

    const label = document.createElement('span');
    label.style.cssText = 'font-size:6px;color:var(--pixel-yellow);white-space:nowrap;min-width:60px;';
    label.textContent = field.label || field.key;
    row.appendChild(label);

    // Get current value from empData
    let currentValue = empData[field.key] ?? field.default ?? '';

    if (field.type === 'secret') {
      const input = document.createElement('input');
      input.type = 'password';
      input.className = 'emp-model-select';
      input.style.cssText = 'flex:1;';
      input.dataset.fieldKey = field.key;
      input.dataset.fieldType = 'secret';
      const isSet = field.key === 'api_key' ? empData.api_key_set : !!empData[`${field.key}_set`];
      const preview = field.key === 'api_key' ? empData.api_key_preview : empData[`${field.key}_preview`];
      input.placeholder = isSet
        ? `Set (${preview || '****'})`
        : '未设置…';
      input.value = '';
      row.appendChild(input);
      // Status indicator
      const status = document.createElement('span');
      status.style.cssText = `font-size:6px;color:${isSet ? 'var(--pixel-green)' : 'var(--pixel-red,#f44)'};white-space:nowrap;`;
      status.textContent = isSet ? '已设置' : '无';
      row.appendChild(status);
    } else if (field.type === 'number') {
      const input = document.createElement('input');
      input.type = 'number';
      input.className = 'emp-model-select';
      input.style.cssText = 'flex:1;';
      input.dataset.fieldKey = field.key;
      input.dataset.fieldType = 'number';
      input.value = currentValue;
      if (field.min !== undefined) input.min = field.min;
      if (field.max !== undefined) input.max = field.max;
      if (field.step !== undefined) input.step = field.step;
      row.appendChild(input);
    } else if (field.type === 'select' && field.options_from === 'api:models') {
      const select = document.createElement('select');
      select.className = 'emp-model-select';
      select.style.cssText = 'flex:1;';
      select.dataset.fieldKey = field.key;
      select.dataset.fieldType = 'select';
      select.innerHTML = '<option value="">加载中…</option>';
      row.appendChild(select);
      // Async load models
      this._populateModelSelect(select, currentValue);
    } else if (field.type === 'select') {
      const select = document.createElement('select');
      select.className = 'emp-model-select';
      select.style.cssText = 'flex:1;';
      select.dataset.fieldKey = field.key;
      select.dataset.fieldType = 'select';
      const options = field.options || [];
      select.innerHTML = options.map(o => {
        const val = typeof o === 'object' ? o.value : o;
        const lbl = typeof o === 'object' ? (o.label || o.value) : o;
        return `<option value="${val}"${val === currentValue ? ' selected' : ''}>${lbl}</option>`;
      }).join('');
      row.appendChild(select);
    } else if (field.type === 'toggle') {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.dataset.fieldKey = field.key;
      cb.dataset.fieldType = 'toggle';
      cb.checked = !!currentValue;
      row.appendChild(cb);
    } else if (field.type === 'textarea') {
      const ta = document.createElement('textarea');
      ta.className = 'emp-model-select';
      ta.style.cssText = 'flex:1;min-height:40px;resize:vertical;';
      ta.dataset.fieldKey = field.key;
      ta.dataset.fieldType = 'textarea';
      ta.value = currentValue;
      if (field.placeholder) ta.placeholder = field.placeholder;
      row.appendChild(ta);
    } else if (field.type === 'readonly') {
      const span = document.createElement('span');
      span.style.cssText = 'font-size:6px;color:var(--pixel-green);flex:1;';
      span.dataset.fieldKey = field.key;
      span.dataset.fieldType = 'readonly';
      if (field.value_from === 'api:sessions' && empData.sessions) {
        const sessions = empData.sessions || [];
        span.textContent = sessions.length > 0
          ? `${sessions.length} session(s): ${sessions.map(s => s.project_id).join(', ')}`
          : '按需启动（无活跃会话）';
      } else {
        span.textContent = currentValue || '-';
      }
      row.appendChild(span);
    } else if (field.type === 'oauth_button') {
      const btn = document.createElement('button');
      btn.id = 'emp-oauth-login-btn';
      btn.className = 'pixel-btn small';
      btn.textContent = empData.oauth_logged_in ? 'Re-login' : 'Login';
      btn.dataset.fieldKey = field.key;
      btn.dataset.fieldType = 'oauth_button';
      btn.addEventListener('click', () => this.startOAuthLogin());
      row.appendChild(btn);
    } else if (field.type === 'action_button') {
      const btn = document.createElement('button');
      btn.className = 'pixel-btn small';
      btn.textContent = field.label || 'Run';
      btn.dataset.fieldKey = field.key;
      btn.dataset.fieldType = 'action_button';
      btn.dataset.action = field.action || '';
      btn.dataset.cvField = field.cv_field || '';
      btn.addEventListener('click', (e) => {
        const sectionEl = e.target.closest('.emp-settings-section');
        this._handleManifestAction(field, empId, sectionEl);
      });
      row.appendChild(btn);
    } else {
      // Default: text input
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'emp-model-select';
      input.style.cssText = 'flex:1;';
      input.dataset.fieldKey = field.key;
      input.dataset.fieldType = 'text';
      input.value = currentValue;
      row.appendChild(input);
    }

    return row;
  }

  async _populateModelSelect(select, currentModel) {
    try {
      const modelsResp = await fetch('/api/models').then(r => r.json());
      const models = modelsResp.models || [];
      select.innerHTML = '<option value="">-- 跟随公司默认 --</option>';
      for (const m of models) {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent = m.name || m.id;
        if (m.id === currentModel) opt.selected = true;
        select.appendChild(opt);
      }
    } catch (err) {
      select.innerHTML = '<option value="">加载失败</option>';
    }
  }

  async _saveManifestSettings(empId) {
    const container = document.getElementById('emp-settings-container');
    const fields = container.querySelectorAll('[data-field-key]');
    const payload = {};

    for (const el of fields) {
      const key = el.dataset.fieldKey;
      const type = el.dataset.fieldType;
      if (type === 'readonly') continue;
      if (type === 'action_button') continue;
      if (key.startsWith('_')) continue;  // internal/ephemeral fields (e.g. _cv_json)
      if (type === 'secret') {
        if (el.value) payload[key] = el.value; // only send if changed
      } else if (type === 'toggle') {
        payload[key] = el.checked;
      } else if (type === 'number') {
        payload[key] = parseFloat(el.value) || 0;
      } else {
        payload[key] = el.value;
      }
    }

    // Map to existing API endpoints
    const saveBtn = document.getElementById('emp-manifest-save-btn');
    saveBtn.disabled = true;
    saveBtn.textContent = '保存中…';

    try {
      // Save hosting (agent family) via hosting endpoint — hot-swap, no restart
      if ('hosting' in payload) {
        const resp = await fetch(`/api/employee/${empId}/hosting`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hosting: payload.hosting }),
        }).then(r => r.json());
        if (resp.status === 'updated') {
          this.logEntry('系统', `Agent family switched to "${payload.hosting}". Active immediately.`, 'system');
        }
      }
      // Save model + temperature via model endpoint
      if ('llm_model' in payload) {
        await fetch(`/api/employee/${empId}/model`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: payload.llm_model, temperature: payload.temperature }),
        });
      }
      // Save API key via api-key endpoint
      if ('api_key' in payload) {
        await fetch(`/api/employee/${empId}/api-key`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ api_key: payload.api_key, model: payload.llm_model }),
        });
      }
      // Save custom settings (target_email, polling_interval, etc.) via generic endpoint
      const reserved = new Set(['hosting', 'llm_model', 'temperature', 'api_key', 'api_provider']);
      const customPayload = {};
      for (const [k, v] of Object.entries(payload)) {
        if (!reserved.has(k)) customPayload[k] = v;
      }
      if (Object.keys(customPayload).length > 0) {
        await fetch(`/api/employee/${empId}/settings`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(customPayload),
        });
      }
      this.logEntry('CEO', `Settings saved for employee #${empId}`, 'ceo');
      // Refresh to show updated settings (await to ensure re-render completes before finally block)
      await this._loadModelOrApiKeySection(empId);
    } catch (err) {
      this.logEntry('系统', `Save failed: ${err.message}`, 'system');
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = '保存';
    }
  }

  /** Registry of manifest action handlers keyed by action name. */
  _manifestActions = {
    hire_from_cv: async (field, empId, sectionEl) => {
      const scope = sectionEl || document.getElementById('emp-settings-container');
      const cvEl = scope.querySelector(`[data-field-key="${field.cv_field}"]`);
      if (!cvEl || !cvEl.value.trim()) {
        this.logEntry('系统', 'Please paste a CV JSON before clicking Hire.', 'system');
        return;
      }
      let cv;
      try {
        cv = JSON.parse(cvEl.value.trim());
      } catch {
        this.logEntry('系统', 'Invalid JSON in CV field.', 'system');
        return;
      }
      const btn = scope.querySelector(`[data-field-key="${field.key}"]`);
      btn.disabled = true;
      btn.textContent = '招聘中…';
      try {
        const resp = await fetch('/api/candidates/hire-from-cv', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cv }),
        }).then(r => r.json());
        if (resp.error) {
          this.logEntry('系统', `Hire failed: ${this._escHtml(resp.error)}`, 'system');
        } else {
          this.logEntry('CEO', `Onboarding started for ${this._escHtml(resp.name)} (${this._escHtml(resp.role)})`, 'ceo');
          cvEl.value = '';
        }
      } catch (err) {
        this.logEntry('系统', `Hire request failed: ${this._escHtml(err.message)}`, 'system');
      } finally {
        btn.disabled = false;
        btn.textContent = field.label || 'Hire';
      }
    },
  };

  async _handleManifestAction(field, empId, sectionEl) {
    const handler = this._manifestActions[field.action];
    if (!handler) {
      console.error(`[manifest] Unknown action: ${field.action}`);
      return;
    }
    await handler(field, empId, sectionEl);
  }

  _renderSelfHostedSection(empId, empData, container) {
    const sessions = empData.sessions || [];
    const hasActive = sessions.some(s => s.status === 'running');
    const statusColor = hasActive ? 'var(--pixel-green)' : 'var(--pixel-yellow)';
    const statusText = hasActive ? '在职' : (sessions.length > 0 ? '空闲' : 'No sessions');
    const currentModel = empData.llm_model || 'opus';
    const claudeModels = [
      { id: 'opus', label: 'Claude Opus' },
      { id: 'sonnet', label: 'Claude Sonnet' },
    ];

    const section = document.createElement('div');
    section.className = 'emp-detail-section-content';
    section.style.cssText = 'display:flex;flex-direction:column;gap:3px;';
    section.innerHTML = `
      <div style="display:flex;align-items:center;gap:4px;">
        <span style="font-size:6px;color:var(--pixel-yellow);min-width:55px;">Agent 形态</span>
        <span style="font-size:6px;color:var(--pixel-cyan);">Claude 会话</span>
      </div>
      <div style="display:flex;align-items:center;gap:4px;">
        <span style="font-size:6px;color:var(--pixel-yellow);min-width:55px;">Model</span>
        <select id="emp-self-hosted-model" class="emp-model-select" style="flex:1;">
          ${claudeModels.map(m => `<option value="${m.id}" ${m.id === currentModel ? 'selected' : ''}>${m.label}</option>`).join('')}
        </select>
      </div>
      <div style="display:flex;align-items:center;gap:4px;">
        <span style="font-size:6px;color:var(--pixel-yellow);min-width:55px;">Status</span>
        <span style="font-size:6px;color:${statusColor};">${statusText}</span>
      </div>
      ${sessions.length > 0 ? `<div style="font-size:5px;color:var(--text-dim);margin-top:2px;">${sessions.length} session(s)</div>` : ''}
    `;
    container.appendChild(section);

    const modelSelect = section.querySelector('#emp-self-hosted-model');
    modelSelect.addEventListener('change', async () => {
      const newModel = modelSelect.value;
      modelSelect.disabled = true;
      try {
        await fetch(`/api/employee/${empId}/model`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: newModel }),
        });
        this.logEntry('CEO', `Updated self-hosted employee #${empId} model to ${newModel}`, 'ceo');
      } catch (e) {
        console.error('Failed to save model:', e);
      } finally {
        modelSelect.disabled = false;
      }
    });
  }

  _renderFallbackModelSection(empId, empData, container) {
    const currentProvider = empData.api_provider || 'openrouter';
    const section = document.createElement('div');
    section.className = 'emp-detail-section-content emp-model-section';
    section.style.cssText = 'display:flex;flex-direction:column;gap:3px;';
    section.innerHTML = `
      <div style="display:flex;align-items:center;gap:4px;">
        <span style="font-size:6px;color:var(--pixel-yellow);min-width:45px;">Provider</span>
        <select id="emp-detail-provider" class="emp-model-select" style="flex:1;">
          <option value="">Loading...</option>
        </select>
      </div>
      <div style="display:flex;align-items:center;gap:4px;">
        <span style="font-size:6px;color:var(--pixel-yellow);min-width:45px;">Model</span>
        <select id="emp-detail-model" class="emp-model-select" style="flex:1;"><option value="">Loading...</option></select>
      </div>
      <div style="display:flex;gap:4px;justify-content:flex-end;">
        <button id="emp-model-save-btn" class="pixel-btn small" disabled>Save</button>
      </div>
    `;
    container.appendChild(section);

    // Populate provider dropdown from API
    fetch('/api/auth/providers')
      .then(r => r.json())
      .then(groups => {
        const providerSelect = document.getElementById('emp-detail-provider');
        if (!providerSelect) return;
        providerSelect.innerHTML = groups
          .map(g => `<option value="${g.group_id}"${g.group_id === currentProvider ? ' selected' : ''}>${g.label}</option>`)
          .join('');
      });

    // Provider change handler
    document.getElementById('emp-detail-provider').addEventListener('change', async (e) => {
      const provider = e.target.value;
      const saveBtn = document.getElementById('emp-model-save-btn');
      saveBtn.disabled = true;
      saveBtn.textContent = '正在切换…';

      try {
        // For now, just apply the provider change (API key can be set separately)
        const resp = await fetch('/api/auth/apply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            scope: 'employee',
            employee_id: empId,
            choice: `${provider}-api-key`,
            api_key: '',
          }),
        });
        const data = await resp.json();
        if (data.error) {
          this.logEntry('系统', `Provider switch failed: ${data.error}`, 'system');
        } else {
          this.logEntry('CEO', `Switched to ${provider}`, 'ceo');
          this._loadModelOrApiKeySection(empId);
        }
      } catch (err) {
        this.logEntry('系统', `Switch failed: ${err.message}`, 'system');
      } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = '保存';
      }
    });

    this._loadModelDropdown(empId, empData);

    // Wire save button to saveEmployeeModel
    document.getElementById('emp-model-save-btn').addEventListener('click', () => this.saveEmployeeModel());
  }

  async _loadModelDropdown(empId, empData) {
    const select = document.getElementById('emp-detail-model');
    const saveBtn = document.getElementById('emp-model-save-btn');
    if (!select || !saveBtn) return;
    select.innerHTML = '<option value="">加载中…</option>';
    saveBtn.disabled = true;

    try {
      const empResp = empData || await fetch(`/api/employee/${empId}`).then(r => r.json());
      const modelsResp = await fetch('/api/models').then(r => r.json());

      const currentModel = empResp.llm_model || '';
      const models = modelsResp.models || [];

      select.innerHTML = '<option value="">-- 使用默认模型 --</option>';
      for (const m of models) {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent = m.name || m.id;
        if (m.id === currentModel) opt.selected = true;
        select.appendChild(opt);
      }
      saveBtn.disabled = false;
    } catch (err) {
      select.innerHTML = '<option value="">加载失败</option>';
      console.error('Model list error:', err);
    }
  }

  saveEmployeeApiKey() {
    const empId = this.viewingEmployeeId;
    if (!empId) return;

    const keyInput = document.getElementById('emp-detail-api-key');
    const modelInput = document.getElementById('emp-api-model-input');
    const saveBtn = document.getElementById('emp-api-key-save-btn');
    saveBtn.disabled = true;

    const payload = {};
    if (keyInput.value) payload.api_key = keyInput.value;
    if (modelInput.value) payload.model = modelInput.value;

    fetch(`/api/employee/${empId}/api-key`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
      .then(r => r.json())
      .then(data => {
        if (data.error) {
          this.logEntry('系统', `API key update failed: ${data.error}`, 'system');
        } else {
          this.logEntry('CEO', `API key updated for ${data.api_provider}`, 'ceo');
          // Refresh the status display
          const keyStatus = document.getElementById('emp-api-key-status');
          keyStatus.textContent = data.api_key_set ? 'Authenticated' : '未填写 Key';
          keyStatus.style.color = data.api_key_set ? 'var(--pixel-green)' : 'var(--pixel-red, #f44)';
          keyInput.value = '';
          keyInput.placeholder = data.api_key_set ? 'API Key 已保存（重新填写可替换）' : '请输入 API Key…';
          // Self-hosted sessions are on-demand, no auto-launch needed
        }
      })
      .catch(err => this.logEntry('系统', `API key update failed: ${err.message}`, 'system'))
      .finally(() => { saveBtn.disabled = false; });
  }

  // ===== Self-Hosted Session Info =====

  async _refreshSessionStatus(empId, empData) {
    const statusEl = document.getElementById('emp-session-status');
    const keyStatus = document.getElementById('emp-api-key-status');
    try {
      // Use sessions from pre-fetched employee data, or fetch them
      let sessions;
      if (empData && empData.sessions) {
        sessions = empData.sessions;
      } else {
        const res = await fetch(`/api/employee/${empId}/sessions`).then(r => r.json());
        sessions = res.sessions || [];
      }
      if (sessions.length > 0) {
        const labels = sessions.map(s => s.project_id).join(', ');
        statusEl.textContent = `会话（${sessions.length}）：${labels}`;
        statusEl.style.color = 'var(--pixel-green)';
        keyStatus.textContent = `共 ${sessions.length} 个会话`;
        keyStatus.style.color = 'var(--pixel-green)';
      } else {
        statusEl.textContent = '按需启动（无活跃会话）';
        statusEl.style.color = 'var(--pixel-blue, #4af)';
        keyStatus.textContent = '就绪';
        keyStatus.style.color = 'var(--pixel-green)';
      }
    } catch {
      statusEl.textContent = '状态未知';
      statusEl.style.color = '#aaa';
    }
  }

  startOAuthLogin() {
    const empId = this.viewingEmployeeId;
    if (!empId) return;

    const btn = document.getElementById('emp-oauth-login-btn');
    btn.disabled = true;
    btn.textContent = '...';

    fetch(`/api/employee/${empId}/oauth/start`, { method: 'POST' })
      .then(r => r.json())
      .then(data => {
        if (data.error) {
          this.logEntry('系统', `OAuth start failed: ${data.error}`, 'system');
          return;
        }
        // Callback redirects back to localhost — fully automatic
        const w = 600, h = 700;
        const left = (screen.width - w) / 2, top = (screen.height - h) / 2;
        const popup = window.open(data.auth_url, 'oauth_login',
          `width=${w},height=${h},left=${left},top=${top},toolbar=no,menubar=no`);
        if (!popup || popup.closed) {
          this.logEntry('系统',
            `<a href="${data.auth_url}" target="_blank" style="color:var(--pixel-green);text-decoration:underline;">点这里打开登录页</a>`,
            'system');
        } else {
          this.logEntry('系统', 'Authorizing... login will complete automatically.', 'system');
        }
      })
      .catch(err => this.logEntry('系统', `OAuth error: ${err.message}`, 'system'))
      .finally(() => { btn.disabled = false; btn.textContent = '登录'; });
  }

  async _tryAutoReadClipboard() {
    const empId = this._oauthEmpId;
    if (!this._oauthState || !empId) return;
    try {
      const text = await navigator.clipboard.readText();
      if (text && text.trim().length > 10) {
        let code = text.trim();
        if (code.includes('#')) code = code.split('#')[0];
        if (code.includes('code=')) {
          try {
            const url = new URL(code.replace('#', '?'));
            code = url.searchParams.get('code') || code;
          } catch { /* use as-is */ }
        }
        this.logEntry('系统', 'Auto-detected code from clipboard, logging in...', 'system');
        if (this._oauthPasteHandler) {
          document.removeEventListener('paste', this._oauthPasteHandler);
          this._oauthPasteHandler = null;
        }
        this._exchangeOAuthCode(empId, code);
        return;
      }
    } catch { /* clipboard not available */ }
    // Fallback: show manual input
    document.getElementById('emp-oauth-code-row').style.display = 'flex';
    this.logEntry('系统',
      'Paste the code (Ctrl+V) anywhere on this page, or type it above and click Submit.',
      'system');
  }

  _exchangeOAuthCode(empId, code) {
    fetch(`/api/employee/${empId}/oauth/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, state: this._oauthState }),
    })
      .then(r => r.json())
      .then(data => {
        if (data.error) {
          this.logEntry('系统', `OAuth failed: ${data.error}`, 'system');
          // Show manual input as fallback
          document.getElementById('emp-oauth-code-row').style.display = 'flex';
        } else {
          this.logEntry('系统', `Login successful! ${data.launch || ''}`, 'system');
          document.getElementById('emp-oauth-code-row').style.display = 'none';
          this._oauthState = null;
          this._loadModelOrApiKeySection(empId);
        }
      })
      .catch(err => this.logEntry('系统', `OAuth error: ${err.message}`, 'system'));
  }

  submitOAuthCode() {
    const empId = this.viewingEmployeeId;
    if (!empId || !this._oauthState) return;

    const input = document.getElementById('emp-oauth-code-input');
    let code = input.value.trim();
    if (!code) return;

    // Handle "code#state" format from Anthropic callback page
    if (code.includes('#')) code = code.split('#')[0];
    // Handle URL format
    if (code.includes('code=')) {
      try {
        const url = new URL(code.replace('#', '?'));
        code = url.searchParams.get('code') || code;
      } catch { /* use as-is */ }
    }

    this._exchangeOAuthCode(empId, code);
  }

  saveEmployeeModel() {
    const empId = this.viewingEmployeeId;
    if (!empId) return;

    const select = document.getElementById('emp-detail-model');
    const model = select.value;
    const saveBtn = document.getElementById('emp-model-save-btn');
    saveBtn.disabled = true;

    fetch(`/api/employee/${empId}/model`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
    })
      .then(r => r.json())
      .then(data => {
        if (data.error) {
          this.logEntry('系统', `Model update failed: ${data.error}`, 'system');
        } else {
          this.logEntry('CEO', `✅ Model updated: ${data.model || 'default'}`, 'ceo');
        }
      })
      .catch(err => this.logEntry('系统', `Update failed: ${err.message}`, 'system'))
      .finally(() => { saveBtn.disabled = false; });
  }

  // ===== Hiring Request (COO → CEO) =====
  showHiringRequestModal(payload) {
    const modal = document.getElementById('hiring-request-modal');
    const bodyEl = document.getElementById('hiring-request-body');

    const skills = (payload.desired_skills || []).join(', ') || 'N/A';
    bodyEl.innerHTML = `
      <div style="margin-bottom:6px;">
        <span style="color:var(--pixel-yellow);font-size:7px;">ROLE</span><br>
        <span style="font-size:8px;">${payload.role}</span>
      </div>
      <div style="margin-bottom:6px;">
        <span style="color:var(--pixel-yellow);font-size:7px;">REASON</span><br>
        <span style="font-size:7px;">${payload.reason}</span>
      </div>
      <div style="margin-bottom:6px;">
        <span style="color:var(--pixel-yellow);font-size:7px;">期望技能</span><br>
        <span style="font-size:7px;">${skills}</span>
      </div>
    `;

    const approveBtn = document.getElementById('hiring-request-approve');
    const rejectBtn = document.getElementById('hiring-request-reject');
    const closeBtn = document.getElementById('hiring-request-close-btn');

    const cleanup = () => { modal.classList.add('hidden'); };

    const decide = (approved) => {
      fetch(`/api/hiring-requests/${payload.request_id}/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approved }),
      })
        .then(r => r.json())
        .then(data => {
          this.logEntry('CEO', `Hiring request ${approved ? 'approved' : 'rejected'}: ${payload.role}`, 'ceo');
        })
        .catch(err => this.logEntry('系统', `Decision failed: ${err.message}`, 'system'));
      cleanup();
    };

    approveBtn.onclick = () => decide(true);
    rejectBtn.onclick = () => decide(false);
    closeBtn.onclick = cleanup;
    modal.onclick = (e) => { if (e.target === modal) cleanup(); };

    modal.classList.remove('hidden');
  }

  // ===== 危险指令审批：指令内容 + 用途说明同框展示 =====
  _startApprovalPolling() {
    const check = async () => {
      try {
        const resp = await fetch('/api/approvals/pending');
        const data = await resp.json();
        const reqs = data.requests || [];
        this._updateApprovalDock(reqs.length);
        for (const req of reqs) {
          if (!this._shownApprovals) this._shownApprovals = new Set();
          if (this._shownApprovals.has(req.request_id)) continue;
          // 「稍后处理」过的不要再自动弹，等用户点浮标
          if (this._deferredApprovals?.has(req.request_id)) continue;
          this._shownApprovals.add(req.request_id);
          this.showApprovalModal(req);
          break; // 一次只弹一条，其余进队列
        }
      } catch (e) { /* 服务未就绪时静默，下一轮再试 */ }
    };
    check();
    if (!this._approvalPollTimer) this._approvalPollTimer = setInterval(check, 5000);

    const dock = document.getElementById('approval-dock');
    if (dock && !dock._bound) {
      dock._bound = true;
      dock.onclick = () => {
        this._deferredApprovals?.clear();
        this._shownApprovals?.clear();
        this._approvalQueue = [];
        document.getElementById('approval-modal')?.classList.add('hidden');
        check();
      };
    }
  }

  _updateApprovalDock(count) {
    const dock = document.getElementById('approval-dock');
    const text = document.getElementById('approval-dock-text');
    if (!dock || !text) return;
    if (count > 0) {
      text.textContent = `${count} 条待审批 · 点这里处理`;
      dock.classList.remove('hidden');
    } else {
      dock.classList.add('hidden');
    }
  }

  showApprovalModal(payload) {
    if (!this._approvalQueue) this._approvalQueue = [];
    if (!this._shownApprovals) this._shownApprovals = new Set();
    if (payload?.request_id) this._shownApprovals.add(payload.request_id);
    const modal = document.getElementById('approval-modal');
    if (!modal) return;
    if (!modal.classList.contains('hidden')) {
      this._approvalQueue.push(payload);
      return;
    }
    this._renderApprovalModal(payload);
  }

  _renderApprovalModal(payload) {
    const modal = document.getElementById('approval-modal');
    const body = document.getElementById('approval-body');
    if (!modal || !body) return;
    const esc = (s) => this._escHtml(String(s == null ? '' : s));
    const tool = esc(payload.tool_name || '未知工具');
    const emp = esc(payload.employee_id || '未知员工');
    const instruction = esc(payload.instruction || '');
    const purpose = esc(payload.purpose || '未提供用途说明');
    const source = esc(payload.purpose_source || '自动生成');
    const reason = esc(payload.reason || '需要人工确认');
    const timeout = Number(payload.timeout || 0);
    const queued = (this._approvalQueue || []).length;
    body.innerHTML = `
      <div class="approval-meta">员工 <b>${emp}</b> · 工具 <b>${tool}</b></div>
      <div class="approval-tags">
        <span class="approval-badge">${reason}</span>
        ${queued ? `<span class="approval-queued">队列中还有 ${queued} 条</span>` : ''}
      </div>
      <div class="approval-section">
        <div class="approval-section-title">📋 这条指令要做什么</div>
        <pre class="approval-command">${instruction}</pre>
      </div>
      <div class="approval-section">
        <div class="approval-section-title">💡 用途说明 <span class="approval-source">（来源：${source}）</span></div>
        <div class="approval-purpose">${purpose}</div>
      </div>
      <div class="approval-warning ${timeout > 0 ? 'is-danger' : 'is-calm'}">${timeout > 0
        ? `⚠️ 批准后立即执行；拒绝则取消。${timeout} 秒内未处理将自动拒绝。`
        : '⏸ 未处理时任务会停在这里等你，不会自动取消，也不会有副作用。'}</div>
    `;
    const noteEl = document.getElementById('approval-note');
    if (noteEl) noteEl.value = '';
    const rememberEl = document.getElementById('approval-remember');
    if (rememberEl) rememberEl.checked = true;

    const cleanup = () => {
      modal.classList.add('hidden');
      const next = (this._approvalQueue || []).shift();
      if (next) setTimeout(() => this._renderApprovalModal(next), 200);
    };
    const decide = (approved, remember) => {
      const note = (document.getElementById('approval-note')?.value || '').trim();
      fetch(`/api/approvals/${esc(payload.request_id)}/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approved, note, remember: !!remember }),
      })
        .then(r => r.json())
        .then(d => {
          if (d.status === 'decided') {
            this.logEntry('CEO', `指令审批：${tool} ${approved ? '已批准' : '已拒绝'}${note ? '（附言）' : ''}`, 'ceo');
            this._showToast(approved ? '已批准，指令继续执行' : '已拒绝，指令已取消',
              approved ? 'success' : 'warning');
          } else {
            this._showToast(d.message || '审批提交失败', 'error');
          }
        })
        .catch(e => this._showToast('审批提交失败：' + (e.message || e), 'error'));
      cleanup();
      this._refreshApprovalDockSoon();
    };
    // 「稍后处理」：不批准也不拒绝，请求仍挂起，任务保持暂停状态
    const defer = () => {
      if (!this._deferredApprovals) this._deferredApprovals = new Set();
      if (payload.request_id) this._deferredApprovals.add(payload.request_id);
      modal.classList.add('hidden');
      const next = (this._approvalQueue || []).shift();
      if (next) setTimeout(() => this._renderApprovalModal(next), 200);
      this._showToast('已放到待办，任务会等你处理（浮标可再次打开）', 'info', 4000);
      this._refreshApprovalDockSoon();
    };

    document.getElementById('approval-approve-btn').onclick =
      () => decide(true, document.getElementById('approval-remember')?.checked);
    document.getElementById('approval-reject-btn').onclick = () => decide(false, false);
    document.getElementById('approval-later-btn').onclick = defer;
    // 关闭 / 点遮罩 = 稍后处理，不再等同于拒绝（避免手滑把任务拒了）
    document.getElementById('approval-close-btn').onclick = defer;
    modal.onclick = (e) => { if (e.target === modal) defer(); };
    modal.classList.remove('hidden');
  }

  _refreshApprovalDockSoon() {
    setTimeout(async () => {
      try {
        const r = await fetch('/api/approvals/pending');
        const d = await r.json();
        this._updateApprovalDock(d.count || (d.requests || []).length);
      } catch (e) { /* 忽略 */ }
    }, 400);
  }

  // ===== Candidate Selection (Boss Online) =====

  async _restorePendingCandidates() {
    try {
      const resp = await fetch('/api/candidates/pending');
      const data = await resp.json();
      const batches = data.batches || {};
      for (const [batchId, batch] of Object.entries(batches)) {
        const candidates = batch.candidates || [];
        if (candidates.length > 0) {
          await this.showCandidateSelection({
            batch_id: batchId,
            candidates,
            roles: batch.roles || [],
          });
          break;  // Show one batch at a time
        }
      }
    } catch (e) {
      console.debug('[bootstrap] No pending candidates:', e);
    }
  }

  async _loadCompanyLlmDefaults(force = false) {
    if (this._companyLlmDefaults && !force) return this._companyLlmDefaults;
    try {
      const data = await fetch('/api/settings/api').then(r => r.json());
      this._companyLlmDefaults = {
        provider: data.default_provider || 'openrouter',
        model: data.default_model || '',
      };
    } catch (e) {
      console.warn('Failed to load company LLM defaults for hiring UI:', e);
      this._companyLlmDefaults = { provider: 'openrouter', model: '' };
    }
    return this._companyLlmDefaults;
  }

  _getCandidateLlmWarning(candidate) {
    const defaults = this._companyLlmDefaults;
    if (!defaults) return null;
    const hosting = candidate.hosting || 'company';
    if (hosting === 'self' || hosting === 'remote') return null;
    const talentProvider = candidate.api_provider || 'openrouter';
    const talentModel = candidate.llm_model || '';
    const providerDiffers = talentProvider !== defaults.provider;
    const modelDiffers = Boolean(defaults.model && talentModel && talentModel !== defaults.model);
    if (!providerDiffers && !modelDiffers) return null;
    return {
      talentProvider,
      talentModel,
      companyProvider: defaults.provider,
      companyModel: defaults.model,
    };
  }

  _getCandidateConfigChoice(candidateId) {
    return Boolean(this._candidateHireConfigChoices?.get(candidateId));
  }

  _setCandidateConfigChoice(candidateId, enabled) {
    if (!this._candidateHireConfigChoices) this._candidateHireConfigChoices = new Map();
    this._candidateHireConfigChoices.set(candidateId, Boolean(enabled));
    if (this._selectedCandidates?.has(candidateId)) {
      const selected = this._selectedCandidates.get(candidateId);
      this._selectedCandidates.set(candidateId, {
        ...selected,
        use_talent_llm_config: Boolean(enabled),
      });
      this._updateBatchBar();
    }
  }

  async showCandidateSelection(payload) {
    await this._loadCompanyLlmDefaults(true);
    this._candidateBatchId = payload.batch_id;
    this._candidateList = payload.candidates || [];
    this._candidateRoles = payload.roles || [];
    this._selectedCandidates = new Map(); // candidateId -> {candidate, role}
    this._candidateHireConfigChoices = new Map(); // candidateId -> bool
    this._interviewingCandidate = null;

    // If no roles structure, wrap flat candidates into a single role group
    if (!this._candidateRoles.length && this._candidateList.length) {
      this._candidateRoles = [{ role: 'Candidates', description: '', candidates: this._candidateList }];
    }

    // Build flat lookup of all candidates
    this._allCandidatesMap = new Map();
    for (const role of this._candidateRoles) {
      for (const c of (role.candidates || [])) {
        const cid = c.talent_id || c.id;
        if (cid) this._allCandidatesMap.set(cid, c);
      }
    }

    const modal = document.getElementById('candidate-modal');
    const jdEl = document.getElementById('candidate-jd');
    const rolesEl = document.getElementById('candidate-roles');

    // JD sidebar
    jdEl.innerHTML = '<div style="font-size:7px;color:var(--pixel-yellow);margin-bottom:4px;">JD — 岗位说明</div>' +
      (payload.jd || '').replace(/\n/g, '<br>');

    // Render role groups
    rolesEl.innerHTML = '';

    for (const roleGroup of this._candidateRoles) {
      const section = document.createElement('div');
      section.className = 'role-group';

      const roleEmoji = ROLE_EMOJI[roleGroup.role] || '🤖';
      const candidateCount = (roleGroup.candidates || []).length;

      const esc = this._escapeHtml;
      section.innerHTML = `
        <div class="role-group-header">
          <span class="role-group-icon">${roleEmoji}</span>
          <span class="role-group-title">${esc(roleGroup.role)}</span>
          <span class="role-group-count">${candidateCount}</span>
          ${roleGroup.description ? `<span class="role-group-desc">${esc(roleGroup.description)}</span>` : ''}
        </div>
        <div class="role-group-cards"></div>
      `;

      const cardsContainer = section.querySelector('.role-group-cards');

      for (const c of (roleGroup.candidates || [])) {
        // 与后端保持一致：后端用 id or talent_id 匹配 selections，这里反过来取
        // 会让「id 和 talent_id 不同」的候选人彻底招不动（batch-hire 报 not found）。
        const cid = c.id || c.talent_id;
        const card = document.createElement('div');
        card.className = 'candidate-card';
        card.dataset.candidateId = cid;
        card.dataset.role = roleGroup.role;

        const emoji = ROLE_EMOJI[c.role] || '🤖';
        const tags = (c.personality_tags || []).join(' / ');
        const skills = (c.skill_set || c.skills || []).map(s => typeof s === 'object' ? s.name : s).join(', ');
        const tools = (c.tool_set || []).map(t => typeof t === 'object' ? t.name : t).join(', ');

        // Score display — handle both old (jd_relevance) and new (score) formats
        const score = c.score || c.jd_relevance || 0;
        const scorePct = Math.min(Math.round(score * 100), 100);
        const scoreColor = scorePct >= 80 ? 'var(--pixel-green)' : scorePct >= 50 ? 'var(--pixel-yellow)' : 'var(--pixel-red)';
        const reasoning = c.reasoning || '';

        const esc = this._escapeHtml;
        const llmModel = c.llm_model || 'default';
        const costPer1m = esc(c.cost_per_1m_tokens ? `$${Number(c.cost_per_1m_tokens).toFixed(2)}/1M` : (c.salary_per_1m_tokens ? `$${Number(c.salary_per_1m_tokens).toFixed(2)}/1M` : 'N/A'));
        const hiringFee = esc(c.hiring_fee != null ? `$${Number(c.hiring_fee).toFixed(2)}` : 'Free');
        const hosting = c.hosting || 'company';
        const familyLabels = { company: '🧠 LangChain', self: '🤖 Claude', openclaw: '🦞 OpenClaw' };
        const hostingLabel = esc(familyLabels[hosting] || hosting);
        const authLabel = esc(c.auth_method === 'oauth' ? 'OAuth 授权' : 'API Key');
        const llmWarning = this._getCandidateLlmWarning(c);
        const warningBadge = llmWarning
          ? `<div class="card-config-warning" title="${esc(`公司默认：${llmWarning.companyProvider}${llmWarning.companyModel ? ` / ${llmWarning.companyModel}` : ''}\n人才偏好：${llmWarning.talentProvider}${llmWarning.talentModel ? ` / ${llmWarning.talentModel}` : ''}`)}">⚠ 与公司默认配置不同</div>`
          : '';

        card.innerHTML = `
          <div class="card-inner">
            <div class="card-front">
              <div class="card-select-indicator"></div>
              <div class="card-avatar">${emoji}</div>
              <div class="card-name">${esc(c.name)}</div>
              <div class="card-role">${esc(c.role)}</div>
              <div class="card-model" title="${esc(llmModel)}">🤖 ${esc(llmModel.split('/').pop())}</div>
              <div class="card-tags">${esc(tags)}</div>
              <div class="card-score-bar">
                <div class="score-fill" style="width:${scorePct}%;background:${scoreColor};"></div>
                <span class="score-label">${scorePct}%</span>
              </div>
              ${reasoning ? `<div class="card-reasoning" title="${esc(reasoning)}">${esc(reasoning.substring(0, 40))}${reasoning.length > 40 ? '...' : ''}</div>` : ''}
              ${warningBadge}
              <div class="card-cost">${costPer1m} | ${hiringFee}</div>
              <div class="card-hosting">${hostingLabel}</div>
            </div>
            <div class="card-back">
              <div class="card-detail-title">Skills</div>
              <div class="card-detail-text">${esc(skills) || 'N/A'}</div>
              <div class="card-detail-title">Tools</div>
              <div class="card-detail-text">${esc(tools) || 'N/A'}</div>
              <div class="card-detail-title">LLM</div>
              <div class="card-detail-text">${esc(llmModel)} (${esc(c.api_provider || 'openrouter')})</div>
              <div class="card-detail-title">Cost</div>
              <div class="card-detail-text">${costPer1m} | Fee: ${hiringFee}</div>
              <div class="card-detail-title">Agent 形态</div>
              <div class="card-detail-text">${hostingLabel} | Auth: ${authLabel}</div>
            </div>
          </div>
        `;

        // Click card to toggle selection; detail button opens detail panel
        card.addEventListener('click', (e) => {
          if (e.target.closest('.pixel-btn')) return;
          this._toggleCandidateSelection(cid, c, roleGroup.role, card);
        });

        // "Details" button below the card
        const detailBtn = document.createElement('button');
        detailBtn.className = 'pixel-btn card-detail-btn';
        detailBtn.textContent = '📋 详情';
        detailBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this._showCandidateDetail(cid, c, roleGroup.role, card);
        });

        // Wrap card + detail button in a container
        const cardWrapper = document.createElement('div');
        cardWrapper.className = 'candidate-card-wrapper';
        cardWrapper.appendChild(card);
        cardWrapper.appendChild(detailBtn);
        cardsContainer.appendChild(cardWrapper);
      }

      rolesEl.appendChild(section);
    }

    // Show batch bar
    this._updateBatchBar();
    modal.classList.remove('hidden');
  }

  _toggleCandidateSelection(candidateId, candidate, role, cardEl) {
    if (this._selectedCandidates.has(candidateId)) {
      this._selectedCandidates.delete(candidateId);
      cardEl.classList.remove('selected');
    } else {
      this._selectedCandidates.set(candidateId, {
        candidate,
        role,
        use_talent_llm_config: this._getCandidateConfigChoice(candidateId),
      });
      cardEl.classList.add('selected');
    }
    this._updateBatchBar();
  }

  _showCandidateDetail(candidateId, candidate, role, cardEl) {
    const panel = document.getElementById('candidate-detail-panel');
    const content = document.getElementById('detail-panel-content');

    // Highlight active card
    document.querySelectorAll('.candidate-card.detail-active').forEach(c => c.classList.remove('detail-active'));
    cardEl.classList.add('detail-active');

    const c = candidate;
    const esc = (s) => this._escapeHtml(s || '');
    const emoji = ROLE_EMOJI[c.role] || '🤖';
    const skills = (c.skill_set || c.skills || []).map(s => {
      if (typeof s === 'object') return `<span class="detail-skill">${esc(s.name)} <em>${esc(s.proficiency)}</em></span>`;
      return `<span class="detail-skill">${esc(s)}</span>`;
    }).join('');
    const tools = (c.tool_set || []).map(t => {
      if (typeof t === 'object') return `<span class="detail-tool">${esc(t.name)}</span>`;
      return `<span class="detail-tool">${esc(t)}</span>`;
    }).join('');
    const tags = (c.personality_tags || []).map(t => `<span class="detail-tag">${esc(t)}</span>`).join('');
    const score = c.score || c.jd_relevance || 0;
    const scorePct = Math.min(Math.round(score * 100), 100);
    const scoreColor = scorePct >= 80 ? 'var(--pixel-green)' : scorePct >= 50 ? 'var(--pixel-yellow)' : 'var(--pixel-red)';
    const llmModel = c.llm_model || 'default';
    const costPer1m = esc(c.cost_per_1m_tokens ? `$${Number(c.cost_per_1m_tokens).toFixed(2)}/1M` : (c.salary_per_1m_tokens ? `$${Number(c.salary_per_1m_tokens).toFixed(2)}/1M` : 'N/A'));
    const hiringFee = esc(c.hiring_fee != null ? `$${Number(c.hiring_fee).toFixed(2)}` : 'Free');
    const hosting = c.hosting || 'company';
    const familyLabels = { company: '🧠 LangChain', self: '🤖 Claude', openclaw: '🦞 OpenClaw' };
    const hostingLabel = esc(familyLabels[hosting] || hosting);
    const authLabel = esc(c.auth_method === 'oauth' ? 'OAuth 授权' : 'API Key');
    const reasoning = c.reasoning || '';
    const llmWarning = this._getCandidateLlmWarning(c);
    const useTalentConfig = this._getCandidateConfigChoice(candidateId);
    const warningSection = llmWarning ? `
      <div class="detail-section">
        <div class="detail-label">配置提醒</div>
        <div class="detail-config-warning-box">
          <div>公司默认：<strong>${esc(llmWarning.companyProvider)}${llmWarning.companyModel ? ` / ${esc(llmWarning.companyModel)}` : ''}</strong></div>
          <div>人才偏好：<strong>${esc(llmWarning.talentProvider)}${llmWarning.talentModel ? ` / ${esc(llmWarning.talentModel)}` : ''}</strong></div>
          <div class="detail-config-warning-note">默认沿用公司配置。打开下面的开关，就会按人才偏好的服务商/模型入职。</div>
        </div>
        <label class="detail-config-toggle">
          <input id="detail-use-talent-config" type="checkbox" ${useTalentConfig ? 'checked' : ''} />
          本次录用按人才偏好的服务商 / 模型
        </label>
      </div>` : '';

    content.innerHTML = `
      <div class="detail-header">
        <div class="detail-avatar">${emoji}</div>
        <div class="detail-name-block">
          <div class="detail-name">${esc(c.name)}</div>
          <div class="detail-role">${esc(c.role)}</div>
        </div>
        <div class="detail-score" style="border-color:${scoreColor}">
          <span style="color:${scoreColor}">${scorePct}%</span>
          <small>match</small>
        </div>
      </div>
      ${reasoning ? `<div class="detail-section"><div class="detail-label">匹配理由</div><div class="detail-text">${esc(reasoning)}</div></div>` : ''}
      ${tags ? `<div class="detail-section"><div class="detail-label">Personality</div><div class="detail-tags-list">${tags}</div></div>` : ''}
      <div class="detail-section"><div class="detail-label">Skills</div><div class="detail-skills-list">${skills || '<em>N/A</em>'}</div></div>
      ${tools ? `<div class="detail-section"><div class="detail-label">Tools</div><div class="detail-tools-list">${tools}</div></div>` : ''}
      ${warningSection}
      <div class="detail-section detail-grid">
        <div><div class="detail-label">使用模型</div><div class="detail-text">🤖 ${esc(llmModel)}</div></div>
        <div><div class="detail-label">Provider</div><div class="detail-text">${esc(c.api_provider || 'openrouter')}</div></div>
        <div><div class="detail-label">Cost</div><div class="detail-text">${costPer1m}</div></div>
        <div><div class="detail-label">招聘费用</div><div class="detail-text">${hiringFee}</div></div>
        <div><div class="detail-label">Agent 形态</div><div class="detail-text">${hostingLabel}</div></div>
        <div><div class="detail-label">Auth</div><div class="detail-text">${authLabel}</div></div>
      </div>
      ${c.description_md ? `<div class="detail-section"><div class="detail-label">Description</div><div class="detail-description md-rendered">${this._renderMarkdown(c.description_md)}</div></div>` : ''}
    `;

    // Wire up panel buttons
    const interviewBtn = document.getElementById('detail-interview-btn');
    const selectBtn = document.getElementById('detail-select-btn');
    const closeBtn = document.getElementById('detail-panel-close');

    const isSelected = this._selectedCandidates.has(candidateId);
    selectBtn.textContent = isSelected ? '✗ Deselect' : '✔ Select';
    selectBtn.className = isSelected ? 'pixel-btn danger' : 'pixel-btn secondary';

    // Replace buttons to remove stale listeners from prior calls
    interviewBtn.replaceWith(interviewBtn.cloneNode(true));
    selectBtn.replaceWith(selectBtn.cloneNode(true));
    closeBtn.replaceWith(closeBtn.cloneNode(true));
    const newInterviewBtn = document.getElementById('detail-interview-btn');
    const newSelectBtn = document.getElementById('detail-select-btn');
    const newCloseBtn = document.getElementById('detail-panel-close');
    const useTalentConfigCheckbox = document.getElementById('detail-use-talent-config');
    newSelectBtn.textContent = isSelected ? '✗ Deselect' : '✔ Select';
    newSelectBtn.className = isSelected ? 'pixel-btn danger' : 'pixel-btn secondary';
    // Only remote (self-hosted) candidates support interview
    const isRemote = (c.hosting === 'self');
    if (!isRemote) {
      newInterviewBtn.disabled = true;
      newInterviewBtn.title = '出于安全考虑，只有远程（自托管）员工支持面试';
      newInterviewBtn.textContent = '🔒 面试';
    } else {
      newInterviewBtn.disabled = false;
      newInterviewBtn.title = '';
      newInterviewBtn.textContent = '💬 面试';
    }
    newInterviewBtn.addEventListener('click', () => {
      if (!isRemote) return;
      this.startInterview(c);
    });
    newSelectBtn.addEventListener('click', () => {
      this._toggleCandidateSelection(candidateId, c, role, cardEl);
      const nowSelected = this._selectedCandidates.has(candidateId);
      newSelectBtn.textContent = nowSelected ? '✗ Deselect' : '✔ Select';
      newSelectBtn.className = nowSelected ? 'pixel-btn danger' : 'pixel-btn secondary';
    });
    if (useTalentConfigCheckbox) {
      useTalentConfigCheckbox.addEventListener('change', () => {
        this._setCandidateConfigChoice(candidateId, useTalentConfigCheckbox.checked);
      });
    }
    newCloseBtn.addEventListener('click', () => {
      panel.classList.add('hidden');
      cardEl.classList.remove('detail-active');
    });

    panel.classList.remove('hidden');
  }

  _updateBatchBar() {
    const count = this._selectedCandidates.size;
    const bar = document.getElementById('candidate-batch-bar');
    const countEl = document.getElementById('candidate-batch-count');
    const btn = document.getElementById('candidate-batch-hire-btn');

    if (count > 0) {
      bar.classList.remove('hidden');
      const talentConfigCount = [...this._selectedCandidates.values()]
        .filter(sel => sel.use_talent_llm_config).length;
      countEl.textContent = talentConfigCount > 0
        ? `${count} selected · ${talentConfigCount} using talent config`
        : `${count} selected`;
      btn.textContent = `招募小队（${count}）`;
      btn.disabled = false;
    } else {
      bar.classList.remove('hidden'); // always show bar for context
      countEl.textContent = '已选 0 人 —— 点击卡片选择';
      btn.textContent = '招募小队（0）';
      btn.disabled = true;
    }
  }

  batchHireCandidates() {
    const selections = [];
    for (const [candidateId, { role }] of this._selectedCandidates) {
      selections.push({
        candidate_id: candidateId,
        role,
        use_talent_llm_config: this._getCandidateConfigChoice(candidateId),
      });
    }

    if (!selections.length) return;

    // Disable button
    const btn = document.getElementById('candidate-batch-hire-btn');
    btn.disabled = true;
    btn.textContent = '正在招募…';

    this.logEntry('CEO', `Batch hiring ${selections.length} candidate(s)...`, 'ceo');

    // Save batch_id — closeCandidateModal won't clear it when _batchHired=true,
    // but keep a local copy as defensive measure
    const batchId = this._candidateBatchId;

    // Mark as hired so closeCandidateModal won't dismiss or clear batch_id
    this._batchHired = true;

    // Show onboarding progress modal
    this._onboardingBatchId = batchId;
    this._showOnboardingProgress(selections);

    // Close candidate modal (UI only — no dismiss, no batch_id cleanup)
    this.closeCandidateModal();
    this._batchHired = false;
    this._candidateBatchId = null;  // batch consumed, clean up

    fetch('/api/candidates/batch-hire', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        batch_id: batchId,
        selections,
      }),
    })
      .then(r => r.json())
      .then(data => {
        if (data.error) {
          this.logEntry('系统', `Batch hire failed: ${data.error}`, 'system');
        } else {
          this.logEntry('CEO', `⏳ Onboarding ${data.count || selections.length} candidate(s) in background...`, 'ceo');
        }
      })
      .catch(err => {
        this.logEntry('系统', `Batch hire error: ${err.message}`, 'system');
      });
  }

  _showOnboardingProgress(selections) {
    const modal = document.getElementById('onboarding-progress-modal');
    const list = document.getElementById('onboarding-progress-list');

    list.innerHTML = '';
    document.getElementById('onboarding-done-btn').classList.add('hidden');
    modal.classList.remove('collapsed');
    this._onboardingItems = new Map();

    for (const sel of selections) {
      const candidate = this._allCandidatesMap ? this._allCandidatesMap.get(sel.candidate_id) : null;
      const name = candidate ? candidate.name : (sel.name || sel.candidate_id);
      const role = sel.role;

      const item = document.createElement('div');
      item.className = 'onboarding-item';
      item.innerHTML = `
        <div class="onboarding-item-header">
          <span class="onboarding-item-name">${name}</span>
          <span class="onboarding-item-role">${role}</span>
        </div>
        <div class="onboarding-steps">
          <div class="onboarding-step waiting" data-step="assigning_id">
            <span class="step-dot"></span>
            <span class="step-label">Assign ID</span>
          </div>
          <div class="onboarding-step waiting" data-step="copying_skills">
            <span class="step-dot"></span>
            <span class="step-label">复制技能</span>
          </div>
          <div class="onboarding-step waiting" data-step="registering_agent">
            <span class="step-dot"></span>
            <span class="step-label">注册 Agent</span>
          </div>
          <div class="onboarding-step waiting" data-step="completed">
            <span class="step-dot"></span>
            <span class="step-label">Ready</span>
          </div>
        </div>
        <div class="onboarding-item-message"></div>
      `;

      list.appendChild(item);
      this._onboardingItems.set(sel.candidate_id, item);
    }

    modal.classList.remove('hidden');
  }

  _handleOnboardingProgress(payload) {
    const { candidate_id, step, message, name } = payload;

    // Ensure modal is visible
    const modal = document.getElementById('onboarding-progress-modal');
    if (modal.classList.contains('hidden')) {
      modal.classList.remove('hidden');
    }

    let item = this._onboardingItems ? this._onboardingItems.get(candidate_id) : null;

    // Create item dynamically if not found (e.g., single hire or modal wasn't pre-populated)
    if (!item) {
      if (!this._onboardingItems) this._onboardingItems = new Map();
      const list = document.getElementById('onboarding-progress-list');
      item = document.createElement('div');
      item.className = 'onboarding-item';
      item.innerHTML = `
        <div class="onboarding-item-header">
          <span class="onboarding-item-name">${name || candidate_id}</span>
          <span class="onboarding-item-role"></span>
        </div>
        <div class="onboarding-steps">
          <div class="onboarding-step waiting" data-step="assigning_id">
            <span class="step-dot"></span>
            <span class="step-label">Assign ID</span>
          </div>
          <div class="onboarding-step waiting" data-step="copying_skills">
            <span class="step-dot"></span>
            <span class="step-label">复制技能</span>
          </div>
          <div class="onboarding-step waiting" data-step="registering_agent">
            <span class="step-dot"></span>
            <span class="step-label">注册 Agent</span>
          </div>
          <div class="onboarding-step waiting" data-step="completed">
            <span class="step-dot"></span>
            <span class="step-label">Ready</span>
          </div>
        </div>
        <div class="onboarding-item-message"></div>
      `;
      list.appendChild(item);
      this._onboardingItems.set(candidate_id, item);
    }

    // Update steps
    const steps = ['assigning_id', 'copying_skills', 'registering_agent', 'completed'];
    const stepIndex = steps.indexOf(step);

    const stepEls = item.querySelectorAll('.onboarding-step');
    stepEls.forEach((el, i) => {
      el.classList.remove('waiting', 'active', 'done', 'failed');
      if (step === 'failed') {
        if (i <= Math.max(stepIndex, 0)) el.classList.add('failed');
        else el.classList.add('waiting');
      } else if (i < stepIndex) {
        el.classList.add('done');
      } else if (i === stepIndex) {
        el.classList.add(step === 'completed' ? 'done' : 'active');
      } else {
        el.classList.add('waiting');
      }
    });

    // Update message
    const msgEl = item.querySelector('.onboarding-item-message');
    if (msgEl) msgEl.textContent = message || '';

    // Mark item status
    if (step === 'completed') {
      item.classList.add('completed');
    } else if (step === 'failed') {
      item.classList.add('failed');
    }

    // Check if all items are done — show close button
    if (this._onboardingItems) {
      const allDone = Array.from(this._onboardingItems.values()).every(
        el => el.classList.contains('completed') || el.classList.contains('failed')
      );
      if (allDone) {
        const closeBtn = document.getElementById('onboarding-done-btn');
        if (closeBtn) closeBtn.classList.remove('hidden');
      }
    }
  }

  closeCandidateModal() {
    const modal = document.getElementById('candidate-modal');
    const wasVisible = !modal.classList.contains('hidden');
    modal.classList.add('hidden');

    // If modal was visible and no candidates were hired, dismiss the shortlist
    if (wasVisible && this._candidateBatchId && (!this._batchHired)) {
      fetch('/api/candidates/dismiss', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batch_id: this._candidateBatchId }),
      }).catch(err => console.warn('Failed to dismiss shortlist:', err));
      this.logEntry('CEO', '🚫 Shortlist dismissed — this recruitment round is cancelled.', 'ceo');
      // Only clear batch_id on dismiss — hired flows manage their own cleanup
      this._candidateBatchId = null;
    }

    this._interviewingCandidate = null;
    this._selectedCandidates = new Map();
    this._candidateHireConfigChoices = new Map();

    // Reset detail panel state so it doesn't flash stale content on reopen
    const detailPanel = document.getElementById('candidate-detail-panel');
    if (detailPanel) detailPanel.classList.add('hidden');
    document.querySelectorAll('.candidate-card.detail-active').forEach(el => el.classList.remove('detail-active'));
  }

  hireCandidate(candidate) {
    // Show loading state
    this.logEntry('CEO', `Processing hire for ${candidate.name}...`, 'ceo');
    // Disable all hire buttons to prevent double-click
    document.querySelectorAll('.pixel-btn.hire').forEach(b => { b.disabled = true; b.textContent = '招聘中…'; });

    fetch('/api/candidates/hire', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        batch_id: this._candidateBatchId,
        candidate_id: candidate.id,
        use_talent_llm_config: this._getCandidateConfigChoice(candidate.talent_id || candidate.id),
      }),
    })
      .then(r => r.json())
      .then(data => {
        if (data.error) {
          this.logEntry('系统', `Hire failed: ${data.error}`, 'system');
          document.querySelectorAll('.pixel-btn.hire').forEach(b => { b.disabled = false; b.textContent = '录用'; });
        } else {
          this.logEntry('CEO', `⏳ Onboarding ${data.name || candidate.name} in background...`, 'ceo');
          this._batchHired = true;
          this.closeCandidateModal();
          this._batchHired = false;
          this._candidateBatchId = null;  // batch consumed
          this.closeInterviewModal();
        }
      })
      .catch(err => {
        this.logEntry('系统', `错误：${err.message}`, 'system');
        document.querySelectorAll('.pixel-btn.hire').forEach(b => { b.disabled = false; b.textContent = '录用'; });
      });
  }

  // ===== Interview Chatbot (separate modal) =====
  startInterview(candidate) {
    this._interviewingCandidate = candidate;
    this._pendingFiles = [];  // files to attach to next message

    const modal = document.getElementById('interview-modal');
    document.getElementById('interview-modal-title').textContent =
      `💬 Interview: ${candidate.name} (${candidate.role})`;

    // Show model badge
    const badge = document.getElementById('interview-model-badge');
    badge.textContent = candidate.llm_model || 'default';

    // Clear chat
    const chat = document.getElementById('interview-chat');
    chat.innerHTML = '';
    this._addChatSystemMsg(`Interview with ${candidate.name} started. Ask questions and the candidate will respond based on their expertise.`);

    // Reset input
    const textarea = document.getElementById('interview-question');
    textarea.value = '';
    textarea.style.height = 'auto';

    // Clear previews
    this._pendingFiles = [];
    this._updatePreviewBar();

    // Setup file input
    const fileInput = document.getElementById('interview-file-input');
    fileInput.value = '';
    fileInput.onchange = () => this._handleFileSelect(fileInput.files);

    // Setup drag-and-drop on chat container
    const container = modal.querySelector('.chat-container');
    container.ondragover = (e) => { e.preventDefault(); container.style.borderColor = 'var(--pixel-cyan)'; };
    container.ondragleave = () => { container.style.borderColor = ''; };
    container.ondrop = (e) => {
      e.preventDefault();
      container.style.borderColor = '';
      if (e.dataTransfer.files.length) this._handleFileSelect(e.dataTransfer.files);
    };

    // Auto-resize textarea
    textarea.oninput = () => {
      textarea.style.height = 'auto';
      textarea.style.height = Math.min(textarea.scrollHeight, 80) + 'px';
    };

    modal.classList.remove('hidden');
    textarea.focus();
  }

  _addChatSystemMsg(text) {
    const chat = document.getElementById('interview-chat');
    const div = document.createElement('div');
    div.className = 'chat-msg-system';
    div.textContent = text;
    chat.appendChild(div);
    this._scrollChatToBottom();
  }

  _addChatBubble(sender, text, type, attachments = []) {
    const chat = document.getElementById('interview-chat');
    const bubble = document.createElement('div');
    bubble.className = `chat-bubble ${type}`;

    const avatar = type === 'outgoing' ? '👔' : '🤖';

    let attachHtml = '';
    for (const att of attachments) {
      if (att.type === 'image') {
        attachHtml += `<img class="bubble-image" src="${att.dataUrl}" alt="attachment" onclick="window.open(this.src)" />`;
      } else if (att.type === 'video') {
        attachHtml += `<video class="bubble-image" src="${att.dataUrl}" controls style="max-height:120px;"></video>`;
      } else {
        attachHtml += `<div class="bubble-file">${att.name}</div>`;
      }
    }

    bubble.innerHTML = `
      <div class="bubble-avatar">${avatar}</div>
      <div class="bubble-content">
        <div class="bubble-sender">${sender}</div>
        <div class="bubble-text">${this._escapeHtml(text)}</div>
        ${attachHtml}
      </div>
    `;
    chat.appendChild(bubble);
    this._scrollChatToBottom();
  }

  _scrollChatToBottom() {
    const container = document.querySelector('.chat-container');
    if (container) container.scrollTop = container.scrollHeight;
  }

  _showTypingIndicator() {
    const typing = document.getElementById('interview-typing');
    if (typing) typing.classList.remove('hidden');
    this._scrollChatToBottom();
  }

  _hideTypingIndicator() {
    const typing = document.getElementById('interview-typing');
    if (typing) typing.classList.add('hidden');
  }

  _handleFileSelect(files) {
    for (const file of files) {
      const reader = new FileReader();
      reader.onload = (e) => {
        let type = 'file';
        if (file.type.startsWith('image/')) type = 'image';
        else if (file.type.startsWith('video/')) type = 'video';

        this._pendingFiles.push({
          name: file.name,
          type,
          dataUrl: e.target.result,
          // Extract base64 from data URL for API
          base64: e.target.result.split(',')[1] || '',
          mimeType: file.type,
        });
        this._updatePreviewBar();
      };
      reader.readAsDataURL(file);
    }
  }

  _updatePreviewBar() {
    const bar = document.getElementById('interview-preview-bar');
    if (!this._pendingFiles.length) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }
    bar.classList.remove('hidden');
    bar.innerHTML = '';
    this._pendingFiles.forEach((f, idx) => {
      const item = document.createElement('div');
      item.className = 'chat-preview-item';
      if (f.type === 'image') {
        item.innerHTML = `<img class="chat-preview-thumb" src="${f.dataUrl}" alt="${f.name}" />`;
      } else if (f.type === 'video') {
        item.innerHTML = `<div class="chat-preview-file">🎬<br>${f.name.substring(0, 8)}</div>`;
      } else {
        item.innerHTML = `<div class="chat-preview-file">📄<br>${f.name.substring(0, 8)}</div>`;
      }
      const removeBtn = document.createElement('button');
      removeBtn.className = 'chat-preview-remove';
      removeBtn.textContent = '×';
      removeBtn.onclick = () => {
        this._pendingFiles.splice(idx, 1);
        this._updatePreviewBar();
      };
      item.appendChild(removeBtn);
      bar.appendChild(item);
    });
  }

  closeInterviewModal() {
    document.getElementById('interview-modal').classList.add('hidden');
  }

  askInterviewQuestion() {
    const textarea = document.getElementById('interview-question');
    const question = textarea.value.trim();
    if ((!question && !this._pendingFiles.length) || !this._interviewingCandidate) return;

    // Gather attachments
    const attachments = [...this._pendingFiles];
    const imageB64s = attachments.filter(f => f.type === 'image').map(f => f.base64);

    // Show CEO message with attachments
    this._addChatBubble('CEO', question || '(attachment)', 'outgoing', attachments);

    // Clear input and previews
    textarea.value = '';
    textarea.style.height = 'auto';
    this._pendingFiles = [];
    this._updatePreviewBar();

    // Show typing indicator
    this._showTypingIndicator();
    const askBtn = document.getElementById('interview-ask-btn');
    askBtn.disabled = true;

    fetch('/api/candidates/interview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: question || 'Please look at the attached content.',
        candidate: this._interviewingCandidate,
        images: imageB64s,
      }),
    })
      .then(r => r.json())
      .then(data => {
        this._hideTypingIndicator();
        if (data.error) {
          this._addChatSystemMsg(`错误：${data.error}`);
        } else {
          this._addChatBubble(
            this._interviewingCandidate.name,
            data.answer,
            'incoming'
          );
        }
      })
      .catch(err => {
        this._hideTypingIndicator();
        this._addChatSystemMsg(`错误：${err.message}`);
      })
      .finally(() => { askBtn.disabled = false; });
  }

  hireCandidateFromInterview() {
    if (this._interviewingCandidate) {
      this.hireCandidate(this._interviewingCandidate);
    }
  }

  // ===== Project Wall =====
  openProjectWall() {
    const modal = document.getElementById('project-modal');
    modal.classList.remove('hidden');
    this.loadProjectList();
  }

  closeProjectWall() {
    document.getElementById('project-modal').classList.add('hidden');
  }

  loadProjectList() {
    const listEl = document.getElementById('project-list');
    listEl.innerHTML = '<div style="color:var(--text-dim);font-size:7px;">加载中…</div>';
    listEl.classList.remove('hidden');
    document.getElementById('project-detail').classList.add('hidden');

    fetch('/api/projects/named')
      .then(r => r.json())
      .then(data => {
        const all = this._sortProjectsNewestFirst(data.projects || []);
        // 已关闭工作区不在主列表里出现，收在底部的「已关闭」抽屉里
        const projects = all.filter(p => p.status !== 'closed');
        const closedProjects = all.filter(p => p.status === 'closed');
        if (all.length === 0) {
          listEl.innerHTML = '<div style="color:var(--text-dim);font-size:7px;">暂无项目记录</div>';
          return;
        }
        listEl.innerHTML = '';
        if (projects.length === 0) {
          listEl.innerHTML = '<div style="color:var(--text-dim);font-size:7px;">暂无打开中的项目（都收在下面的「已关闭」里）</div>';
        }
        projects.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
        for (const p of projects) {
          const card = document.createElement('div');
          card.className = 'project-card';
          const statusIcon = p.status === 'completed' ? '\u2705' : (p.status === 'archived' ? '\uD83D\uDCE6' : '\uD83D\uDD04');
          const date = p.created_at ? p.created_at.substring(0, 10) : '';
          const costStr = p.cost_usd ? ` · $${p.cost_usd.toFixed(3)}` : '';
          const name = p.name || p.task || p.project_id;
          card.innerHTML = `
            <div class="project-card-header">
              <span>${statusIcon} ${this._escHtml(name.substring(0, 50))}${name.length > 50 ? '...' : ''}</span>
              <span class="project-card-date">${date}</span>
            </div>
            <div class="project-card-meta">
              ${p.iteration_count || 0} iteration(s) | ${p.file_count || 0} files${costStr}${p.current_owner ? ' · ' + this._escHtml(p.current_owner) : ''}
            </div>
          `;
          card.style.cursor = 'pointer';
          card.addEventListener('click', () => {
            // Show iteration split view (same as sidebar)
            this._showProjectInModal(p.project_id);
          });
          listEl.appendChild(card);
        }
        if (closedProjects.length) this._renderClosedWall(closedProjects, listEl);
      })
      .catch(err => {
        listEl.innerHTML = `<div style="color:var(--pixel-red);font-size:7px;">加载失败：${this._escHtml(err.message)}</div>`;
      });
  }

  /** 项目墙底部的「已关闭」抽屉：默认收起，展开后可逐个重新打开。 */
  _renderClosedWall(closedProjects, listEl) {
    const drawer = document.createElement('div');
    drawer.className = 'project-closed-drawer';
    drawer.innerHTML = `<div class="project-closed-head">&#128274; 已关闭 ${closedProjects.length} 个（代码保留，点开可恢复）</div>`;
    const body = document.createElement('div');
    body.className = 'project-closed-body hidden';

    closedProjects.sort((a, b) => (b.closed_at || b.created_at || '').localeCompare(a.closed_at || a.created_at || ''));
    for (const p of closedProjects) {
      const name = p.name || p.task || p.project_id;
      const row = document.createElement('div');
      row.className = 'project-closed-row';
      const label = document.createElement('span');
      label.textContent = `\uD83D\uDD12 ${name.substring(0, 40)}${name.length > 40 ? '...' : ''}`;
      label.title = `项目 ID：${p.project_id}\n关闭时间：${p.closed_at || p.completed_at || '未知'}`;
      const btn = document.createElement('button');
      btn.className = 'pixel-btn secondary';
      btn.style.cssText = 'font-size:6px;padding:2px 6px;';
      btn.textContent = '重新打开';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._reopenWorkspace(p.project_id, name);
      });
      row.appendChild(label);
      row.appendChild(btn);
      body.appendChild(row);
    }

    const head = drawer.querySelector('.project-closed-head');
    head.style.cursor = 'pointer';
    head.addEventListener('click', () => body.classList.toggle('hidden'));
    drawer.appendChild(body);
    listEl.appendChild(drawer);
  }

  _showProjectInModal(projectId) {
    // Reuse _openProjectDetail logic but stay inside the already-open modal
    const listEl = document.getElementById('project-list');
    const detailEl = document.getElementById('project-detail');
    const contentEl = document.getElementById('project-detail-content');
    listEl.classList.add('hidden');
    detailEl.classList.remove('hidden');
    contentEl.innerHTML = '<div style="color:var(--text-dim);font-size:7px;">加载中…</div>';

    fetch(`/api/projects/named/${encodeURIComponent(projectId)}?_t=${Date.now()}`)
      .then(r => r.json())
      .then(proj => {
        if (proj.error || !proj.project_id) {
          this._renderBrokenProject(projectId, proj.error || '项目数据缺失', contentEl);
          return;
        }
        this._renderProjectDetail(projectId, proj, contentEl);
      })
      .catch(err => {
        this._renderBrokenProject(projectId, err.message, contentEl);
      });
  }

  loadProjectDetail(projectId) {
    const listEl = document.getElementById('project-list');
    const detailEl = document.getElementById('project-detail');
    const contentEl = document.getElementById('project-detail-content');

    listEl.classList.add('hidden');
    detailEl.classList.remove('hidden');
    contentEl.innerHTML = '<div style="color:var(--text-dim);font-size:7px;">加载中…</div>';

    fetch(`/api/projects/${encodeURIComponent(projectId)}`)
      .then(r => r.json())
      .then(doc => {
        if (doc.error) {
          contentEl.innerHTML = `<div style="color:var(--pixel-red);">${doc.error}</div>`;
          return;
        }
        let html = `<h4 style="color:var(--pixel-yellow);font-size:8px;margin:6px 0;">${doc.task || ''}</h4>`;
        html += `<div style="font-size:6px;color:var(--text-dim);margin-bottom:8px;">`;
        html += `Status: ${doc.status} | Routed to: ${doc.routed_to} | Created: ${(doc.created_at || '').substring(0, 19)}`;
        if (doc.completed_at) html += ` | Completed: ${doc.completed_at.substring(0, 19)}`;
        html += `</div>`;

        // Timeline
        const timeline = doc.timeline || [];
        if (timeline.length > 0) {
          html += `<div style="font-size:7px;color:var(--pixel-cyan);margin:6px 0 4px;">Timeline (${timeline.length} entries):</div>`;
          for (const entry of timeline) {
            const time = (entry.time || '').substring(11, 19);
            html += `<div style="font-size:6px;line-height:1.8;border-left:2px solid var(--border);padding-left:6px;margin:2px 0;">`;
            html += `<span style="color:var(--text-dim);">[${time}]</span> `;
            html += `<span style="color:var(--pixel-green);">${entry.employee_id}</span> `;
            html += `<span style="color:var(--pixel-yellow);">${entry.action}</span>`;
            if (entry.detail) {
              html += `<div style="color:var(--pixel-white);margin-top:1px;">${this._escHtml(entry.detail)}</div>`;
            }
            html += `</div>`;
          }
        }

        // Cost & Budget
        const cost = doc.cost || {};
        if (cost.actual_cost_usd > 0 || cost.budget_estimate_usd > 0) {
          html += `<div style="font-size:7px;color:var(--pixel-cyan);margin:8px 0 4px;">成本与预算：<span style="font-size:5px;color:var(--text-dim);">（估算）</span></div>`;
          const actual = cost.actual_cost_usd || 0;
          const budget = cost.budget_estimate_usd || 0;
          const tokens = cost.token_usage || {};
          let budgetLine = '';
          if (budget > 0) {
            const pct = ((actual / budget) * 100).toFixed(1);
            const pctColor = pct > 100 ? 'var(--pixel-red)' : 'var(--pixel-green)';
            budgetLine = ` / Budget: $${budget.toFixed(3)} (<span style="color:${pctColor};">${pct}%</span>)`;
          }
          html += `<div style="font-size:6px;color:var(--pixel-white);margin:2px 0;">Actual: $${actual.toFixed(4)}${budgetLine}</div>`;
          html += `<div style="font-size:6px;color:var(--text-dim);margin:2px 0;">Tokens: ${(tokens.input||0).toLocaleString()} in / ${(tokens.output||0).toLocaleString()} out</div>`;
          // Breakdown table
          const breakdown = cost.breakdown || [];
          if (breakdown.length > 0) {
            html += `<table style="font-size:5px;width:100%;border-collapse:collapse;margin-top:4px;">`;
            html += `<tr style="color:var(--text-dim);"><th style="text-align:left;">Employee</th><th>Model</th><th>Tokens</th><th>Cost</th></tr>`;
            for (const b of breakdown) {
              html += `<tr><td>${b.employee_id}</td><td>${(b.model||'').split('/').pop()}</td><td>${(b.total_tokens||0).toLocaleString()}</td><td>$${(b.cost_usd||0).toFixed(4)}</td></tr>`;
            }
            html += `</table>`;
          }
        }

        // Output
        if (doc.output) {
          html += `<div style="font-size:7px;color:var(--pixel-cyan);margin:8px 0 4px;">最终产出：</div>`;
          html += `<div style="font-size:6px;color:var(--pixel-white);background:var(--bg-dark);padding:6px;border:1px solid var(--border);">${doc.output}</div>`;
        }

        // Documents — lazy tree (click to expand directories)
        html += `<div style="font-size:7px;color:var(--pixel-cyan);margin:8px 0 4px;">Documents:</div>`;
        html += `<div class="lazy-file-tree" data-project-id="${this._escHtml(projectId)}" data-path="" style="font-size:6px;">
          <div style="color:var(--text-dim);">正在加载文件…</div>
        </div>`;

        contentEl.innerHTML = html;
        this._initLazyFileTrees(contentEl);
      })
      .catch(err => {
        contentEl.innerHTML = `<div style="color:var(--pixel-red);">加载失败：${this._escHtml(err.message)}</div>`;
      });
  }


  /**
   * Build a side-by-side diff view HTML string.
   */
  _buildDiffView(oldContent, newContent) {
    const oldLines = oldContent.split('\n');
    const newLines = newContent.split('\n');
    const truncAt = 60;

    let html = '<div class="file-edit-diff">';
    html += '<div class="fe-diff-header"><span class="fe-diff-old-h">Original</span><span class="fe-diff-new-h">New</span></div>';
    html += '<div class="fe-diff-body">';
    html += '<div class="fe-diff-col fe-diff-old">';
    for (let i = 0; i < Math.min(oldLines.length, truncAt); i++) {
      const cls = (i < newLines.length && oldLines[i] !== newLines[i]) ? ' fe-changed' : '';
      html += `<div class="fe-diff-line${cls}">${this._escapeHtml(oldLines[i])}</div>`;
    }
    if (oldLines.length > truncAt) html += `<div class="fe-diff-line fe-truncated">... (${oldLines.length - truncAt} more lines)</div>`;
    html += '</div>';
    html += '<div class="fe-diff-col fe-diff-new">';
    for (let i = 0; i < Math.min(newLines.length, truncAt); i++) {
      const cls = (i >= oldLines.length) ? ' fe-added'
        : (oldLines[i] !== newLines[i]) ? ' fe-changed' : '';
      html += `<div class="fe-diff-line${cls}">${this._escapeHtml(newLines[i])}</div>`;
    }
    if (newLines.length > truncAt) html += `<div class="fe-diff-line fe-truncated">... (${newLines.length - truncAt} more lines)</div>`;
    html += '</div></div></div>';
    return html;
  }


  // ===== Workflow Viewer/Editor =====
  openWorkflowPanel() {
    const modal = document.getElementById('workflow-modal');
    modal.classList.remove('hidden');
    this.loadWorkflowList();
  }

  closeWorkflowPanel() {
    document.getElementById('workflow-modal').classList.add('hidden');
    this.currentWorkflowName = null;
    document.getElementById('workflow-content').classList.add('hidden');
    document.getElementById('workflow-rendered').classList.add('hidden');
    document.getElementById('workflow-placeholder').classList.remove('hidden');
    document.getElementById('workflow-edit-btn').disabled = true;
    document.getElementById('workflow-save-btn').classList.add('hidden');
    document.getElementById('workflow-save-btn').disabled = true;
  }

  // ===== 需求澄清（Intake Clarification）=====
  /**
   * 弹出选择题让 CEO 补全需求，返回 Promise:
   *   - 用户确认 → resolve(拼装好的完整需求文本)
   *   - 用户取消/关闭 → resolve(null)
   *
   * @param {string} rawTask 用户原始输入
   * @param {object} clarify { reason, questions: [{id, question, options, multi}] }
   */
  _askIntakeQuestions(rawTask, clarify) {
    return new Promise((resolve) => {
      const modal = document.getElementById('intake-modal');
      const reasonEl = document.getElementById('intake-reason');
      const qBox = document.getElementById('intake-questions');
      const submitBtn = document.getElementById('intake-submit-btn');
      const skipBtn = document.getElementById('intake-skip-btn');
      const closeBtn = document.getElementById('intake-close-btn');
      if (!modal || !qBox) {
        // DOM 缺失 → 直接放行，不要卡住用户
        resolve(rawTask);
        return;
      }

      if (clarify.reason) reasonEl.textContent = clarify.reason;
      qBox.innerHTML = '';

      // 每个问题：{ id, question, options[], multi } → DOM
      const answers = {};   // qid -> string | string[]

      clarify.questions.forEach((q, qi) => {
        const wrap = document.createElement('div');
        wrap.className = 'intake-q';

        const title = document.createElement('div');
        title.className = 'intake-q-title';
        title.textContent = `${qi + 1}. ${q.question}${q.multi ? '（可多选）' : ''}`;
        wrap.appendChild(title);

        const opts = document.createElement('div');
        opts.className = 'intake-opts';
        answers[q.id] = q.multi ? [] : '';

        q.options.forEach((opt) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'intake-opt';
          btn.textContent = opt;
          btn.onclick = () => {
            if (q.multi) {
              const cur = answers[q.id];
              const idx = cur.indexOf(opt);
              if (idx >= 0) { cur.splice(idx, 1); btn.classList.remove('selected'); }
              else { cur.push(opt); btn.classList.add('selected'); }
            } else {
              // 单选：清掉同组其他选中
              opts.querySelectorAll('.intake-opt').forEach(b => b.classList.remove('selected'));
              btn.classList.add('selected');
              answers[q.id] = opt;
            }
          };
          opts.appendChild(btn);
        });

        wrap.appendChild(opts);
        qBox.appendChild(wrap);
      });

      const close = (result) => {
        modal.classList.add('hidden');
        submitBtn.onclick = null;
        skipBtn.onclick = null;
        closeBtn.onclick = null;
        resolve(result);
      };

      submitBtn.onclick = async () => {
        // 拼装：问题文本 + 选中答案
        const payload = [];
        clarify.questions.forEach((q) => {
          const a = answers[q.id];
          const val = Array.isArray(a) ? a.join('、') : a;
          if (val && val.trim()) payload.push({ question: q.question, answer: val });
        });
        try {
          const res = await fetch('/api/intake/compose', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ task: rawTask, answers: payload }),
          }).then(r => r.json());
          close(res && res.task ? res.task : rawTask);
        } catch (e) {
          console.warn('[intake] compose failed, using raw task:', e);
          close(rawTask);
        }
      };

      skipBtn.onclick = () => close(rawTask);
      closeBtn.onclick = () => close(null);

      modal.classList.remove('hidden');
    });
  }

  // ===== Generic Popup System =====
  // Usage from backend: publish event "open_popup" with payload:
  //   { type: "info"|"confirm"|"url"|"oauth", title, message, url, buttons, agent }
  openPopup(opts = {}) {
    const modal = document.getElementById('generic-popup-modal');
    const title = document.getElementById('generic-popup-title');
    const body = document.getElementById('generic-popup-body');
    const footer = document.getElementById('generic-popup-footer');

    title.textContent = opts.title || 'Notification';
    body.innerHTML = '';
    footer.innerHTML = '';
    footer.style.display = 'none';

    const type = opts.type || 'info';

    // Message text
    if (opts.message) {
      const msg = document.createElement('div');
      msg.className = 'popup-message';
      msg.textContent = opts.message;
      body.appendChild(msg);
    }

    // URL display + open button
    if (opts.url) {
      const urlBox = document.createElement('div');
      urlBox.className = 'popup-url-box';
      urlBox.textContent = opts.url;
      urlBox.title = '点一下打开';
      urlBox.onclick = () => window.open(opts.url, '_blank');
      body.appendChild(urlBox);
    }

    // Type-specific behavior
    if (type === 'oauth' && opts.url) {
      const actions = document.createElement('div');
      actions.className = 'popup-actions';
      const openBtn = document.createElement('button');
      openBtn.className = 'pixel-btn';
      openBtn.textContent = '授权';
      openBtn.onclick = () => {
        const w = 600, h = 700;
        const left = (screen.width - w) / 2, top = (screen.height - h) / 2;
        const popup = window.open(opts.url, 'oauth_popup',
          `width=${w},height=${h},left=${left},top=${top},toolbar=no,menubar=no`);
        if (!popup || popup.closed) {
          window.open(opts.url, '_blank');
        }
      };
      actions.appendChild(openBtn);
      body.appendChild(actions);
    }

    if (type === 'confirm') {
      footer.style.display = 'flex';
      const confirmBtn = document.createElement('button');
      confirmBtn.className = 'pixel-btn';
      confirmBtn.textContent = opts.confirm_label || '确认';
      confirmBtn.onclick = () => {
        if (opts.callback_url) {
          fetch(opts.callback_url, { method: 'POST' })
            .then(() => this.closePopup())
            .catch(() => this.closePopup());
        } else {
          this.closePopup();
        }
      };
      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'pixel-btn secondary';
      cancelBtn.textContent = '取消';
      cancelBtn.onclick = () => this.closePopup();
      footer.appendChild(cancelBtn);
      footer.appendChild(confirmBtn);
    }

    // Credentials input form
    if (type === 'credentials' && opts.fields) {
      const form = document.createElement('div');
      form.style.cssText = 'display:flex;flex-direction:column;gap:6px;margin-top:8px;';
      const inputs = {};
      for (const f of opts.fields) {
        const label = document.createElement('label');
        label.style.cssText = 'font-size:7px;color:var(--text-dim);';
        label.textContent = f.label || f.name;
        const input = document.createElement('input');
        input.type = f.secret ? 'password' : 'text';
        input.placeholder = f.placeholder || '';
        input.value = f.default || '';
        input.style.cssText = 'width:100%;background:var(--bg-dark);color:var(--pixel-white);border:2px solid var(--border);font-family:"Press Start 2P",monospace;font-size:7px;padding:6px;';
        inputs[f.name] = input;
        form.appendChild(label);
        form.appendChild(input);
      }
      body.appendChild(form);

      footer.style.display = 'flex';
      const submitBtn = document.createElement('button');
      submitBtn.className = 'pixel-btn';
      submitBtn.textContent = opts.submit_label || '提交';
      submitBtn.onclick = () => {
        const values = {};
        for (const [k, inp] of Object.entries(inputs)) values[k] = inp.value;
        const url = opts.callback_url || `/api/credentials/${opts.service_name || 'default'}`;
        fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(values),
        }).catch(err => console.error('[credentials submit] failed:', err));
        this.closePopup();
      };
      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'pixel-btn secondary';
      cancelBtn.textContent = '取消';
      cancelBtn.onclick = () => this.closePopup();
      footer.appendChild(cancelBtn);
      footer.appendChild(submitBtn);
    }

    // Custom buttons
    if (opts.buttons && Array.isArray(opts.buttons)) {
      footer.style.display = 'flex';
      for (const btn of opts.buttons) {
        const el = document.createElement('button');
        el.className = btn.primary ? 'pixel-btn' : 'pixel-btn secondary';
        el.textContent = btn.label || '确定';
        if (btn.url) {
          el.onclick = () => window.open(btn.url, '_blank');
        } else if (btn.close) {
          el.onclick = () => this.closePopup();
        } else if (btn.callback_url) {
          el.onclick = () => {
            fetch(btn.callback_url, { method: 'POST' }).catch(err => console.error('[button callback] failed:', err));
            this.closePopup();
          };
        }
        footer.appendChild(el);
      }
    }

    modal.classList.remove('hidden');
  }

  closePopup() {
    document.getElementById('generic-popup-modal').classList.add('hidden');
  }

  loadWorkflowList() {
    fetch('/api/workflows')
      .then(r => r.json())
      .then(data => {
        const list = document.getElementById('workflow-list');
        list.innerHTML = '';
        for (const wf of (data.workflows || [])) {
          const item = document.createElement('div');
          item.className = 'workflow-item';
          item.textContent = wf.name;
          item.addEventListener('click', () => this.loadWorkflow(wf.name));
          list.appendChild(item);
        }
      })
      .catch(err => this.logEntry('系统', `Failed to load workflows: ${err.message}`, 'system'));
  }

  loadWorkflow(name) {
    document.getElementById('workflow-placeholder').classList.add('hidden');
    fetch(`/api/workflows/${encodeURIComponent(name)}`)
      .then(r => r.json())
      .then(data => {
        if (data.error) {
          this.logEntry('系统', data.error, 'system');
          return;
        }
        this.currentWorkflowName = name;
        this._currentWorkflowRaw = data.content;
        // Show rendered markdown view (default)
        const rendered = document.getElementById('workflow-rendered');
        rendered.innerHTML = '<div class="md-rendered">' + this._renderMarkdown(data.content) + '</div>';
        rendered.classList.remove('hidden');
        document.getElementById('workflow-content').classList.add('hidden');
        document.getElementById('workflow-placeholder').classList.add('hidden');
        document.getElementById('workflow-edit-btn').disabled = false;
        document.getElementById('workflow-save-btn').classList.add('hidden');

        // Highlight active item
        document.querySelectorAll('.workflow-item').forEach(el => {
          el.classList.toggle('active', el.textContent === name);
        });
      })
      .catch(err => this.logEntry('系统', `加载失败：${err.message}`, 'system'));
  }

  toggleWorkflowEdit() {
    const textarea = document.getElementById('workflow-content');
    const rendered = document.getElementById('workflow-rendered');
    const editBtn = document.getElementById('workflow-edit-btn');
    const saveBtn = document.getElementById('workflow-save-btn');

    if (textarea.classList.contains('hidden')) {
      // Switch to edit mode
      textarea.value = this._currentWorkflowRaw;
      textarea.classList.remove('hidden');
      rendered.classList.add('hidden');
      editBtn.textContent = '👁 预览';
      saveBtn.classList.remove('hidden');
      saveBtn.disabled = false;
    } else {
      // Switch back to rendered view
      this._currentWorkflowRaw = textarea.value;
      rendered.innerHTML = '<div class="md-rendered">' + this._renderMarkdown(textarea.value) + '</div>';
      textarea.classList.add('hidden');
      rendered.classList.remove('hidden');
      editBtn.textContent = '✎ 编辑';
      saveBtn.classList.add('hidden');
    }
  }

  saveWorkflow() {
    if (!this.currentWorkflowName) return;
    const content = document.getElementById('workflow-content').value;
    fetch(`/api/workflows/${encodeURIComponent(this.currentWorkflowName)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    })
      .then(r => r.json())
      .then(data => {
        if (data.error) {
          this.logEntry('系统', `Save failed: ${data.error}`, 'system');
        } else {
          this.logEntry('CEO', `📋 Workflow updated: ${this.currentWorkflowName}`, 'ceo');
          // Switch back to rendered view after save
          this._currentWorkflowRaw = content;
          const rendered = document.getElementById('workflow-rendered');
          rendered.innerHTML = '<div class="md-rendered">' + this._renderMarkdown(content) + '</div>';
          document.getElementById('workflow-content').classList.add('hidden');
          rendered.classList.remove('hidden');
          document.getElementById('workflow-edit-btn').textContent = '✎ 编辑';
          document.getElementById('workflow-save-btn').classList.add('hidden');
        }
      })
      .catch(err => this.logEntry('系统', `Save failed: ${err.message}`, 'system'));
  }

  // ===== Meeting Room Zoom =====
  openMeetingRoom(room) {
    this.viewingRoomId = room.id;
    const modal = document.getElementById('meeting-modal');
    modal.classList.remove('hidden');

    // Remove stale agenda from previous meeting
    const oldAgenda = document.getElementById('meeting-agenda-list');
    if (oldAgenda) oldAgenda.parentElement.remove();

    // Title
    document.getElementById('meeting-modal-title').textContent = `🏢 ${room.name}`;

    // Status
    const led = document.getElementById('meeting-modal-status-led');
    const statusText = document.getElementById('meeting-modal-status-text');
    if (room.is_booked) {
      led.className = 'status-led booked';
      statusText.textContent = '会议中';
    } else {
      led.className = 'status-led free';
      statusText.textContent = '可用';
    }

    // Capacity
    document.getElementById('meeting-capacity').textContent = `可容纳 ${room.capacity} 人`;

    // Participants
    const partEl = document.getElementById('meeting-participants');
    if (room.is_booked && room.participants && room.participants.length > 0) {
      const ROLE_COLORS = { hr: '#4488ff', coo: '#ff8844', ceo: '#ffd700' };
      partEl.innerHTML = room.participants.map(pid => {
        const color = ROLE_COLORS[pid] || '#00ff88';
        const emp = (window.officeRenderer?.state?.employees || []).find(e => e.id === pid);
        const label = emp ? `${emp.nickname || emp.name} (${emp.role})` : pid;
        return `<div class="meeting-participant">
          <span class="meeting-participant-dot" style="background:${color}"></span>
          <span>${label}</span>
        </div>`;
      }).join('');
    } else {
      partEl.innerHTML = '<div style="color:var(--text-dim)">暂无参会人</div>';
    }

    // Show CEO input if room is booked (meeting in progress)
    const ceoInputArea = document.getElementById('meeting-ceo-input-area');
    if (room.is_booked) {
      ceoInputArea.classList.remove('hidden');
    } else {
      ceoInputArea.classList.add('hidden');
    }

    // Restore cached agenda for this room (survives modal close/reopen)
    const cachedAgenda = this._meetingAgendaCache[room.id];
    if (cachedAgenda && cachedAgenda.items && cachedAgenda.items.length > 0) {
      this._renderMeetingAgenda(cachedAgenda);
    }

    // Load chat history from API
    const chatEl = document.getElementById('meeting-chat-messages');
    chatEl.innerHTML = '<div class="chat-empty">加载中…</div>';
    fetch(`/api/rooms/${encodeURIComponent(room.id)}/chat`)
      .then(r => r.json())
      .then(messages => {
        chatEl.innerHTML = '';
        if (!messages || messages.length === 0) {
          chatEl.innerHTML = '<div class="chat-empty">暂无会议记录</div>';
        } else {
          for (const msg of messages) {
            this._appendChatMessage(msg);
          }
        }
      })
      .catch(err => {
        console.error('[loadChat] failed:', err);
        chatEl.innerHTML = '<div class="chat-empty">会议记录加载失败</div>';
      });
  }

  // ===== 会议纪要 =====
  openMeetingMinutes(room) {
    const modal = document.getElementById('meeting-modal');
    modal.classList.remove('hidden');
    document.getElementById('meeting-modal-title').textContent = `会议纪要：${room.name}`;

    // Reuse meeting modal body area for minutes list
    const chatEl = document.getElementById('meeting-chat-messages');
    chatEl.innerHTML = '<div class="chat-empty">正在加载纪要…</div>';

    // Hide CEO input and info panel clutter
    const ceoInputArea = document.getElementById('meeting-ceo-input-area');
    if (ceoInputArea) ceoInputArea.classList.add('hidden');

    fetch(`/api/rooms/${encodeURIComponent(room.id)}/minutes`)
      .then(r => r.json())
      .then(minutes => {
        if (!minutes || minutes.length === 0) {
          chatEl.innerHTML = '<div class="chat-empty">暂无已归档会议</div>';
          return;
        }
        chatEl.innerHTML = '';
        const list = document.createElement('div');
        list.className = 'meeting-minutes-list';
        for (const m of minutes) {
          const card = document.createElement('div');
          card.className = 'meeting-minute-card';
          const dateStr = m.minute_id ? m.minute_id.split('_').slice(-2).join(' ') : '';
          card.innerHTML = `
            <div class="meeting-minute-topic">${this._escHtml(m.topic || 'Untitled')}</div>
            <div class="meeting-minute-meta">${m.message_count || 0} messages · ${m.participants?.length || 0} participants · ${dateStr}</div>
          `;
          card.style.cursor = 'pointer';
          card.addEventListener('click', () => this._showMeetingMinuteDetail(m.minute_id));
          list.appendChild(card);
        }
        chatEl.appendChild(list);
      })
      .catch(err => {
        console.error('[meetingMinutes] failed:', err);
        chatEl.innerHTML = '<div class="chat-empty">纪要加载失败</div>';
      });
  }

  _showMeetingMinuteDetail(minuteId) {
    const chatEl = document.getElementById('meeting-chat-messages');
    chatEl.innerHTML = '<div class="chat-empty">加载中…</div>';

    fetch(`/api/meeting-minutes/${encodeURIComponent(minuteId)}`)
      .then(r => r.json())
      .then(data => {
        if (!data || data.error) {
          chatEl.innerHTML = '<div class="chat-empty">未找到</div>';
          return;
        }
        chatEl.innerHTML = '';
        // Back button
        const backBtn = document.createElement('button');
        backBtn.textContent = '返回列表';
        backBtn.className = 'btn-small';
        backBtn.style.marginBottom = '8px';
        backBtn.addEventListener('click', () => {
          // Re-open the minutes list for this room
          this.openMeetingMinutes({ id: data.room_id, name: data.room_name || data.room_id });
        });
        chatEl.appendChild(backBtn);

        // Summary
        if (data.summary) {
          const summaryEl = document.createElement('div');
          summaryEl.className = 'meeting-minute-detail';
          summaryEl.innerHTML = `<h4>纪要摘要</h4><pre>${this._escHtml(data.summary)}</pre>`;
          chatEl.appendChild(summaryEl);
        }

        // Chat messages
        const messages = data.messages || [];
        for (const msg of messages) {
          this._appendChatMessage(msg);
        }
      })
      .catch(err => {
        console.error('[minuteDetail] failed:', err);
        chatEl.innerHTML = '<div class="chat-empty">加载失败</div>';
      });
  }

  _refreshMeetingModalStatus(room) {
    const led = document.getElementById('meeting-modal-status-led');
    const statusText = document.getElementById('meeting-modal-status-text');
    const ceoInputArea = document.getElementById('meeting-ceo-input-area');
    if (room.is_booked) {
      led.className = 'status-led booked';
      statusText.textContent = '会议中';
      ceoInputArea.classList.remove('hidden');
    } else {
      led.className = 'status-led free';
      statusText.textContent = '可用';
      ceoInputArea.classList.add('hidden');
    }
    // Update participants
    const partEl = document.getElementById('meeting-participants');
    if (room.is_booked && room.participants && room.participants.length > 0) {
      const ROLE_COLORS = { hr: '#4488ff', coo: '#ff8844', ceo: '#ffd700' };
      partEl.innerHTML = room.participants.map(pid => {
        const color = ROLE_COLORS[pid] || '#00ff88';
        const emp = (window.officeRenderer?.state?.employees || []).find(e => e.id === pid);
        const label = emp ? `${emp.nickname || emp.name} (${emp.role})` : pid;
        return `<div class="meeting-participant">
          <span class="meeting-participant-dot" style="background:${color}"></span>
          <span>${label}</span>
        </div>`;
      }).join('');
    } else {
      partEl.innerHTML = '<div style="color:var(--text-dim)">暂无参会人</div>';
    }
  }

  closeMeetingRoom() {
    document.getElementById('meeting-ceo-input-area').classList.add('hidden');
    this.viewingRoomId = null;
    document.getElementById('meeting-modal').classList.add('hidden');
  }

  _appendChatMessage(entry) {
    const chatEl = document.getElementById('meeting-chat-messages');
    // Remove empty placeholder if present
    const empty = chatEl.querySelector('.chat-empty');
    if (empty) empty.remove();

    const roleClass = {
      'HR': 'role-hr', 'COO': 'role-coo', 'CEO': 'role-ceo',
    }[entry.role] || 'role-employee';

    const div = document.createElement('div');
    div.className = `chat-msg ${roleClass}`;
    div.innerHTML = `<span class="chat-time">[${entry.time}]</span> <span class="chat-speaker">${entry.speaker}:</span> ${entry.message}`;
    chatEl.appendChild(div);
    // Auto-scroll to bottom
    chatEl.scrollTop = chatEl.scrollHeight;
  }

  _renderMeetingAgenda(data) {
    let agendaEl = document.getElementById('meeting-agenda-list');
    if (!agendaEl) {
      // Create agenda container in the info panel
      const infoPanel = document.getElementById('meeting-info-panel');
      if (!infoPanel) return;
      const block = document.createElement('div');
      block.className = 'meeting-info-block';
      block.innerHTML = '<div class="meeting-info-label">议程</div><div id="meeting-agenda-list" class="meeting-agenda-list"></div>';
      infoPanel.appendChild(block);
      agendaEl = document.getElementById('meeting-agenda-list');
    }
    const items = data.items || [];
    const current = data.current_index;
    const completed = new Set(data.completed || []);
    agendaEl.innerHTML = items.map((item, i) => {
      const done = completed.has(i);
      const active = i === current;
      const cls = done ? 'agenda-done' : active ? 'agenda-active' : 'agenda-pending';
      const icon = done ? '✅' : active ? '▶' : '⬜';
      return `<div class="agenda-item ${cls}">${icon} ${this._escHtml(item)}</div>`;
    }).join('');
  }

  async _sendMeetingRoomMessage() {
    const input = document.getElementById('meeting-ceo-input');
    const text = input.value.trim();
    if (!text || !this.viewingRoomId) return;
    input.value = '';
    try {
      await fetch(`/api/rooms/${encodeURIComponent(this.viewingRoomId)}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: text }),
      });
    } catch (e) {
      console.error('Failed to send meeting room message:', e);
    }
    // Message appears via WebSocket meeting_chat event
  }

  // ===== Ex-Employee Wall =====
  openExEmployeeWall() {
    const modal = document.getElementById('ex-employee-modal');
    modal.classList.remove('hidden');
    this.loadExEmployees();
  }

  closeExEmployeeWall() {
    document.getElementById('ex-employee-modal').classList.add('hidden');
  }

  loadExEmployees() {
    const listEl = document.getElementById('ex-employee-list');
    listEl.innerHTML = '<div style="color:var(--text-dim);font-size:7px;">加载中…</div>';

    // Use state data if available, otherwise fetch
    const exEmps = window.officeRenderer?.state?.ex_employees || [];
    if (exEmps.length > 0) {
      this._renderExEmployees(exEmps);
      return;
    }

    fetch('/api/ex-employees')
      .then(r => r.json())
      .then(data => {
        const list = data.ex_employees || [];
        if (list.length === 0) {
          listEl.innerHTML = '<div style="color:var(--text-dim);font-size:7px;">暂无离职员工</div>';
          return;
        }
        this._renderExEmployees(list);
      })
      .catch(err => {
        listEl.innerHTML = `<div style="color:var(--pixel-red);font-size:7px;">加载失败：${this._escHtml(err.message)}</div>`;
      });
  }

  _renderExEmployees(exEmps) {
    const listEl = document.getElementById('ex-employee-list');
    if (exEmps.length === 0) {
      listEl.innerHTML = '<div style="color:var(--text-dim);font-size:7px;">暂无离职员工</div>';
      return;
    }
    listEl.innerHTML = '';
    for (const emp of exEmps) {
      const card = document.createElement('div');
      card.className = 'ex-employee-card';
      const emoji = ROLE_EMOJI[emp.role] || '🤖';
      const nn = emp.nickname ? `(${emp.nickname})` : '';
      const skills = (emp.skills || []).slice(0, 3).map(s => ZH_SKILL[s] || s).join('、');
      card.innerHTML = `
        <div class="ex-emp-info">
          <div class="ex-emp-name">${emoji} ${emp.name} ${nn}</div>
          <div class="ex-emp-role">${zhTitle(emp)} — ${emp.department ? zhDept(emp.department) : ''}</div>
          <div class="ex-emp-skills">${skills}</div>
        </div>
        <button class="pixel-btn small rehire-btn" data-id="${emp.id}">🔄 重新录用</button>
      `;
      card.querySelector('.rehire-btn').addEventListener('click', () => this.rehireEmployee(emp));
      listEl.appendChild(card);
    }
  }

  rehireEmployee(emp) {
    if (!confirm(`Confirm rehire ${emp.name}${emp.nickname ? '(' + emp.nickname + ')' : ''}? Will restart from Lv.1.`)) return;

    fetch(`/api/ex-employees/${encodeURIComponent(emp.id)}/rehire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    })
      .then(r => r.json())
      .then(data => {
        if (data.error) {
          this.logEntry('系统', `Rehire failed: ${data.error}`, 'system');
        } else {
          this.logEntry('CEO', `🔄 Rehired: ${data.name}`, 'ceo');
          this.bootstrap();
          this.loadExEmployees(); // Refresh the list
        }
      })
      .catch(err => this.logEntry('系统', `错误：${err.message}`, 'system'));
  }

  // ===== Global API Settings =====
  // ===== Announcements =====

  async _loadAnnouncements() {
    const list = document.getElementById('announcements-list');
    if (!list) return;
    const since = localStorage.getItem('onboarding-timestamp') || '';
    const dismissed = JSON.parse(localStorage.getItem('dismissed-announcements') || '[]');
    try {
      const resp = await fetch(`/api/announcements?since=${encodeURIComponent(since)}`);
      const data = await resp.json();
      const items = (data.announcements || []).filter(a => !dismissed.includes(a.id));
      if (!items.length) {
        list.innerHTML = '<div style="color:#666;font-size:10px;text-align:center;padding:20px 0;">暂无新公告</div>';
        return;
      }
      list.innerHTML = items.map(a => `
        <div class="announcement-item" data-id="${a.id}">
          <button class="announcement-dismiss" title="忽略" onclick="window.app._dismissAnnouncement(${a.id})">&times;</button>
          <div class="announcement-title"><a href="${this._escAttr(a.url)}" target="_blank" rel="noopener">${this._escHtml(a.title)}</a></div>
          <div class="announcement-body">${this._renderMarkdownBasic(a.body)}</div>
          <div class="announcement-meta">${new Date(a.created_at).toLocaleDateString()} &middot; ${this._escHtml(a.author)}</div>
        </div>
      `).join('');
    } catch (e) {
      list.innerHTML = '<div style="color:#666;font-size:10px;text-align:center;padding:20px 0;">公告加载失败</div>';
    }
  }

  _dismissAnnouncement(id) {
    const dismissed = JSON.parse(localStorage.getItem('dismissed-announcements') || '[]');
    if (!dismissed.includes(id)) dismissed.push(id);
    localStorage.setItem('dismissed-announcements', JSON.stringify(dismissed));
    const el = document.querySelector(`.announcement-item[data-id="${id}"]`);
    if (el) el.remove();
    // Update badge
    const remaining = document.querySelectorAll('.announcement-item').length;
    if (!remaining) {
      document.getElementById('announcements-badge')?.classList.add('hidden');
      document.getElementById('announcements-list').innerHTML = '<div style="color:#666;font-size:10px;text-align:center;padding:20px 0;">暂无新公告</div>';
    }
  }

  async _checkAnnouncementsBadge() {
    const since = localStorage.getItem('onboarding-timestamp') || '';
    const dismissed = JSON.parse(localStorage.getItem('dismissed-announcements') || '[]');
    try {
      const resp = await fetch(`/api/announcements?since=${encodeURIComponent(since)}`);
      const data = await resp.json();
      const count = (data.announcements || []).filter(a => !dismissed.includes(a.id)).length;
      const badge = document.getElementById('announcements-badge');
      if (badge) badge.classList.toggle('hidden', count === 0);
    } catch (e) { /* silent */ }
  }

  _renderMarkdownBasic(text) {
    if (!text) return '';
    // Basic markdown: links, images, bold, italic, line breaks
    return text
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '<img src="$2" alt="$1" />')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/\*(.+?)\*/g, '<em>$1</em>')
      .replace(/\n/g, '<br>');
  }

  _escAttr(s) { return (s || '').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }

  // ===== 长期记忆（用户偏好 / 系统约定 / 项目记忆）=====
  async _renderMemorySettings() {
    const container = document.getElementById('memory-settings-content');
    if (!container) return;
    const esc = (s) => this._escHtml(String(s == null ? '' : s));
    container.innerHTML = '<div class="memory-hint">加载中…</div>';
    try {
      const [memResp, projResp] = await Promise.all([
        fetch('/api/memory'),
        fetch('/api/projects'),
      ]);
      const mem = await memResp.json();
      const projData = await projResp.json();
      const projects = projData.projects || [];
      this._memoryData = mem;
      const current = this._currentCeoProject || '';
      let projOptions = projects.map(p =>
        `<option value="${esc(p.project_id)}"${p.project_id === current ? ' selected' : ''}>${esc(p.name || p.project_id)}</option>`
      ).join('');
      for (const pm of (mem.projects || [])) {
        if (!projects.some(p => p.project_id === pm.project_id)) {
          projOptions += `<option value="${esc(pm.project_id)}">${esc(pm.project_id)}（已有记忆）</option>`;
        }
      }
      container.innerHTML = `
        <div class="memory-panel">
          <div class="memory-row">
            <label class="memory-label">记忆层级</label>
            <select id="memory-scope-select" class="memory-select">
              <option value="user">👤 用户偏好（跨项目）</option>
              <option value="system">⚙️ 系统约定（跨项目）</option>
              <option value="project">📁 项目记忆</option>
            </select>
          </div>
          <div class="memory-row hidden" id="memory-project-row">
            <label class="memory-label">项目</label>
            <select id="memory-project-select" class="memory-select">${projOptions || '<option value="">（无项目）</option>'}</select>
          </div>
          <textarea id="memory-textarea" class="memory-textarea" spellcheck="false" placeholder="用中文写下要长期记住的内容…"></textarea>
          <div class="memory-actions">
            <button id="memory-save-btn" class="pixel-btn small">💾 保存记忆</button>
            <span id="memory-save-status" class="memory-status"></span>
          </div>
          <div class="memory-hint">保存后新任务立即读到；正在跑的任务下次启动时生效。记忆文件存在 F 盘项目目录内，不会写 C 盘。</div>
          <div class="memory-hint">🤖 文件末尾的「自动记录」区块是员工自己维护的：任务失败、被你拒绝的操作、你说过的长期要求，都会自动追加到这里（同类内容会去重）。你可以随时删改。</div>
        </div>`;
      container.querySelector('#memory-scope-select')?.addEventListener('change', () => this._loadMemoryIntoEditor());
      container.querySelector('#memory-project-select')?.addEventListener('change', () => this._loadMemoryIntoEditor());
      container.querySelector('#memory-save-btn')?.addEventListener('click', () => this._saveMemorySettings());
      this._loadMemoryIntoEditor();
    } catch (e) {
      container.innerHTML = `<div class="memory-hint">读取失败：${esc(e.message || e)}</div>`;
    }
  }

  async _loadMemoryIntoEditor() {
    const scope = document.getElementById('memory-scope-select')?.value || 'user';
    const projectRow = document.getElementById('memory-project-row');
    if (projectRow) projectRow.classList.toggle('hidden', scope !== 'project');
    const editor = document.getElementById('memory-textarea');
    const status = document.getElementById('memory-save-status');
    if (status) status.textContent = '';
    if (!editor) return;
    if (scope === 'user') { editor.value = this._memoryData?.user || ''; return; }
    if (scope === 'system') { editor.value = this._memoryData?.system || ''; return; }
    const pid = document.getElementById('memory-project-select')?.value || '';
    editor.value = '';
    if (!pid) { editor.value = '（请先选择一个项目）'; return; }
    try {
      const resp = await fetch('/api/memory?project_id=' + encodeURIComponent(pid));
      const data = await resp.json();
      if (document.getElementById('memory-scope-select')?.value === 'project') {
        editor.value = data.project || '';
      }
    } catch (e) {
      if (document.getElementById('memory-scope-select')?.value === 'project') {
        editor.value = '（读取失败：' + (e.message || e) + '）';
      }
    }
  }

  async _saveMemorySettings() {
    const scope = document.getElementById('memory-scope-select')?.value || 'user';
    const content = document.getElementById('memory-textarea')?.value || '';
    const projectId = scope === 'project'
      ? (document.getElementById('memory-project-select')?.value || '') : '';
    if (scope === 'project' && !projectId) {
      this._showToast('请先选择一个项目', 'warning');
      return;
    }
    const status = document.getElementById('memory-save-status');
    if (status) status.textContent = '保存中…';
    try {
      const resp = await fetch('/api/memory', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope, content, project_id: projectId }),
      });
      const data = await resp.json();
      if (data.status === 'saved') {
        if (status) {
          const name = (data.file || '').split(/[\\/]/).pop();
          status.textContent = '已保存：' + name;
          status.className = 'memory-status ok';
        }
        if (this._memoryData) {
          if (scope === 'user') this._memoryData.user = content;
          else if (scope === 'system') this._memoryData.system = content;
        }
        this._showToast('记忆已保存，新任务立即生效', 'success');
      } else {
        if (status) { status.textContent = data.error || '保存失败'; status.className = 'memory-status err'; }
        this._showToast(data.error || '保存失败', 'error');
      }
    } catch (e) {
      if (status) { status.textContent = '保存失败'; status.className = 'memory-status err'; }
      this._showToast('保存失败：' + (e.message || e), 'error');
    }
  }

  async _renderApiSettings() {
    const container = document.getElementById('api-settings-content');
    container.innerHTML = '<div style="color:var(--text-dim);font-size:7px;padding:6px;">加载中…</div>';
    try {
      const [settingsResp, groupsResp] = await Promise.all([
        fetch('/api/settings/api'),
        fetch('/api/auth/providers'),
      ]);
      const settings = await settingsResp.json();
      const groups = await groupsResp.json();
      const tm = settings.talent_market || {};

      const defaultProvider = settings.default_provider || 'openrouter';
      const defaultModel = settings.default_model || '';

      let html = '';
      // Dynamic LLM provider cards
      for (const group of groups) {
        const providerId = group.group_id;
        const bodyId = `api-${providerId}-body`;
        // Check if this provider has a key set from settings
        const providerSettings = settings[providerId] || {};
        const isConfigured = providerSettings.api_key_set || false;
        const isDefault = providerId === defaultProvider;
        // [PATCH] custom / azure 的用户端点不是注册表里写死的，必须让用户填。
        // 上游这里完全没有 base_url 输入框，导致 custom provider 只有 Key 没地址。
        const needsEndpoint = (providerId === 'custom' || providerId === 'azure');
        const currentBaseUrl = (providerSettings.base_url || (isDefault ? (settings.default_base_url || '') : '')) || '';

        // Anthropic: show Setup Token (OAuth) as primary, API Key as fallback
        const hasSetupToken = group.choices && group.choices.some(c => c.auth_method === 'setup_token' && c.available);
        const oauthSection = hasSetupToken ? `
              <div style="margin-bottom:6px;">
                <label class="api-field-label">安装令牌（推荐）</label>
                <div class="api-card-actions">
                  <button class="pixel-btn small" onclick="app._startCompanyOAuth()">使用 Anthropic 账号授权</button>
                  <span id="api-oauth-result" class="api-test-result"></span>
                  <div id="oauth-code-input" style="display:none;margin-top:4px;">
                    <label style="font-size:5.5px;color:var(--pixel-yellow);">粘贴 Anthropic 返回的授权码：</label>
                    <div style="display:flex;gap:4px;margin-top:2px;">
                      <input id="oauth-code-field" type="text" placeholder="粘贴回调页给出的 授权码#state" style="flex:1;font-size:6px;padding:3px 6px;background:var(--bg-dark);color:var(--pixel-green);border:1px solid var(--border);font-family:monospace;" />
                      <button class="pixel-btn small" onclick="app._submitOAuthCode()">Submit</button>
                    </div>
                  </div>
                </div>
              </div>
              <div style="border-top:1px solid var(--border);padding-top:4px;margin-top:4px;">
                <label class="api-field-label" style="font-size:5.5px;color:var(--text-dim);">或者直接用 API Key</label>
              </div>` : '';

        html += `
          <div class="api-provider-card${isDefault ? ' is-default' : ''}">
            <div class="api-card-header api-card-toggle" data-target="${bodyId}">
              <span class="api-status-dot ${isConfigured ? 'online' : 'offline'}"></span>
              <span class="api-card-title">${group.label}</span>
              ${isDefault ? '<span style="font-size:5px;color:var(--pixel-green);margin-left:4px;">DEFAULT</span>' : ''}
              <span class="api-card-hint" style="font-size:5.5px;color:var(--text-dim);margin-left:4px;">${group.hint}</span>
              <span class="api-card-arrow">&#9660;</span>
            </div>
            <div id="${bodyId}" class="api-card-body collapsed">
              ${oauthSection}
              ${needsEndpoint ? `
              <label class="api-field-label">Base URL</label>
              <input type="text" id="api-${providerId}-baseurl" class="api-key-input"
                     placeholder="${this._escAttr(currentBaseUrl || 'https://your-endpoint.com/v1')}" />
              <div style="font-size:5.5px;color:var(--text-dim);margin:2px 0 6px;">
                任何兼容 OpenAI 协议的端点。注意：地址要以 <b>/v1</b> 结尾。
                ${currentBaseUrl ? '<br>已保存：<span style="color:var(--pixel-green)">' + this._escAttr(currentBaseUrl) + '</span>' : '<br><span style="color:var(--pixel-yellow)">还没填 —— 必填！</span>'}
              </div>
              ` : ''}
              <label class="api-field-label">API Key</label>
              <input type="password" id="api-${providerId}-key" class="api-key-input" placeholder="${isConfigured ? '••••••••' : '请输入 API Key…'}" />
              <div class="api-card-actions">
                <button class="pixel-btn small api-test-btn" onclick="app._testProviderKey('${providerId}')">Test</button>
                <button class="pixel-btn small" onclick="app._saveProviderKey('${providerId}')">Save</button>
                <span id="api-${providerId}-result" class="api-test-result"></span>
              </div>
              <div style="margin-top:6px;border-top:1px solid var(--border);padding-top:6px;">
                <label class="api-field-label">默认模型</label>
                <input type="text" id="api-${providerId}-model-text" class="api-key-input"
                       placeholder="可以直接输入模型名，也可以从下面选择"
                       value="${this._escAttr(isDefault ? defaultModel : '')}"
                       style="margin-bottom:3px;" />
                <select id="api-${providerId}-model" class="emp-model-select" style="font-size:6px;width:100%;padding:3px 4px;background:var(--bg-dark);color:var(--pixel-green);border:1px solid var(--border);">
                  ${isDefault && defaultModel ? `<option value="${this._escAttr(defaultModel)}" selected>${this._escAttr(defaultModel)}</option>` : '<option value="">选择模型…</option>'}
                </select>
                <div class="api-card-actions" style="margin-top:4px;">
                  <button class="pixel-btn small${isDefault ? '' : ' api-test-btn'}" onclick="app._setDefaultProvider('${providerId}')"
                    ${!isConfigured ? 'disabled title="请先保存 API Key"' : ''}>${isDefault ? '保存模型' : '设为默认'}</button>
                  <span id="api-${providerId}-default-result" class="api-test-result"></span>
                </div>
              </div>
            </div>
          </div>
        `;
      }

      // Talent Market card (unchanged)
      html += `
        <div class="api-provider-card">
          <div class="api-card-header api-card-toggle" data-target="api-tm-body">
            <span class="api-status-dot ${tm.connected ? 'online' : (tm.mode === 'local' ? 'online' : 'offline')}"></span>
            <span class="api-card-title">人才市场</span>
            <span class="api-card-status">${tm.connected ? '☁️ Cloud' : (tm.local_talent_count > 0 ? '💾 Local (' + tm.local_talent_count + ')' : '⚠️ Not Connected')}</span>
            <span class="api-card-arrow">&#9660;</span>
          </div>
          <div id="api-tm-body" class="api-card-body collapsed">
            <div class="tm-status-info" style="font-size:6.5px;margin-bottom:4px;color:var(--text-dim);">
              ${tm.mode === 'remote'
                ? (tm.connected
                  ? '✅ 已连接云端人才市场'
                  : tm.api_key_set
                    ? '❌ Cloud connection failed'
                    : '⚠️ 还没配置 API Key')
                : '💾 使用本地人才市场（共 ' + (tm.local_talent_count || 0) + ' 位人才）'}
            </div>
            <div style="margin:6px 0;display:flex;align-items:center;gap:6px;">
              <label style="font-size:6.5px;color:var(--text-dim);margin-right:2px;">Mode:</label>
              <input type="hidden" id="api-tm-mode-val" value="${tm.mode || 'local'}" />
              <button class="pixel-btn small" id="api-tm-mode-local"
                onclick="document.getElementById('api-tm-mode-val').value='local';this.style.borderColor='var(--pixel-green)';this.style.color='var(--pixel-green)';document.getElementById('api-tm-mode-remote').style.borderColor='';document.getElementById('api-tm-mode-remote').style.color='';document.getElementById('api-tm-remote-opts').style.display='none'"
                style="font-size:5.5px;padding:2px 6px;${tm.mode === 'local' ? 'border-color:var(--pixel-green);color:var(--pixel-green);' : ''}">💾 Local</button>
              <button class="pixel-btn small" id="api-tm-mode-remote"
                onclick="document.getElementById('api-tm-mode-val').value='remote';this.style.borderColor='var(--pixel-cyan)';this.style.color='var(--pixel-cyan)';document.getElementById('api-tm-mode-local').style.borderColor='';document.getElementById('api-tm-mode-local').style.color='';document.getElementById('api-tm-remote-opts').style.display='block'"
                style="font-size:5.5px;padding:2px 6px;${tm.mode === 'remote' ? 'border-color:var(--pixel-cyan);color:var(--pixel-cyan);' : ''}">☁️ Remote</button>
            </div>
            <div id="api-tm-remote-opts" style="${tm.mode === 'remote' ? '' : 'display:none;'}">
              <label class="api-field-label">API Key</label>
              <input type="password" id="api-tm-key" class="api-key-input" placeholder="${tm.api_key_set ? tm.api_key_preview : '（无）'}" />
              ${tm.api_key_set ? `
              <div style="margin:6px 0;display:flex;align-items:center;gap:6px;">
                <input type="checkbox" id="api-tm-use-ai" ${tm.use_ai_search ? 'checked' : ''} style="accent-color:var(--pixel-green);" />
                <label for="api-tm-use-ai" style="font-size:6.5px;color:var(--pixel-yellow);cursor:pointer;">
                  AI 智能搜索（可提升候选人质量）
                </label>
              </div>` : ''}
            </div>
            <div class="api-card-actions">
              <button class="pixel-btn small" onclick="app._saveApiSettings('talent_market')">Save</button>
              <span id="api-tm-result" class="api-test-result"></span>
            </div>
          </div>
        </div>
      `;

      container.innerHTML = html;
      // Bind toggle for provider cards + lazy-load models on expand
      container.querySelectorAll('.api-card-toggle').forEach(hdr => {
        hdr.addEventListener('click', () => {
          const body = document.getElementById(hdr.dataset.target);
          if (body) {
            const wasCollapsed = body.classList.contains('collapsed');
            hdr.classList.toggle('collapsed');
            body.classList.toggle('collapsed');
            // Load models when expanding a configured provider
            if (wasCollapsed) {
              const providerId = hdr.dataset.target.replace('api-', '').replace('-body', '');
              this._loadProviderModels(providerId);
            }
          }
        });
      });
    } catch (e) {
      container.innerHTML = `<div style="color:var(--pixel-red);font-size:7px;padding:6px;">错误：${e.message}</div>`;
    }
  }

  async _saveApiSettings(provider) {
    if (provider === 'talent_market') {
      const body = { provider };
      const key = document.getElementById('api-tm-key').value.trim();
      if (key) body.api_key = key;
      const aiCheckbox = document.getElementById('api-tm-use-ai');
      if (aiCheckbox) body.use_ai_search = aiCheckbox.checked;
      const modeVal = document.getElementById('api-tm-mode-val');
      if (modeVal) body.mode = modeVal.value;
      try {
        const resp = await fetch('/api/settings/api', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await resp.json();
        if (data.status === 'updated') {
          this._settingsLoaded = false;
          this._renderApiSettings();
        }
      } catch (e) {
        console.error('Save API settings error:', e);
      }
    }
  }

  async _saveProviderKey(providerId) {
    const keyInput = document.getElementById(`api-${providerId}-key`);
    const resultEl = document.getElementById(`api-${providerId}-result`);
    const apiKey = keyInput ? keyInput.value.trim() : '';
    if (!apiKey) { if (resultEl) { resultEl.textContent = '未填写 Key'; resultEl.className = 'api-test-result fail'; } return; }

    // [PATCH] 把 base_url / 模型名一起带上。
    // 上游只提交 api_key，于是 custom provider 存了 Key 却没端点，调用必然失败。
    const body = {
      scope: 'company',
      choice: `${providerId}-api-key`,
      api_key: apiKey,
    };
    const baseInput = document.getElementById(`api-${providerId}-baseurl`);
    const baseUrl = baseInput ? baseInput.value.trim() : '';
    if (baseUrl) body.base_url = baseUrl;
    const modelText = document.getElementById(`api-${providerId}-model-text`);
    const modelSel = document.getElementById(`api-${providerId}-model`);
    const model = (modelText && modelText.value.trim()) || (modelSel && modelSel.value.trim()) || '';
    if (model) body.model = model;

    // 明显的输入错误先挡住，别等保存完才发现
    if ((providerId === 'custom' || providerId === 'azure') && !baseUrl) {
      if (resultEl) {
        resultEl.textContent = '必须填写 Base URL';
        resultEl.className = 'api-test-result fail';
      }
      return;
    }
    if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
      if (resultEl) {
        resultEl.textContent = 'URL 必须以 http(s):// 开头';
        resultEl.className = 'api-test-result fail';
      }
      return;
    }

    try {
      const resp = await fetch('/api/auth/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await resp.json();
      if (data.status === 'applied') {
        if (resultEl) { resultEl.textContent = '已保存'; resultEl.className = 'api-test-result success'; }
        this._settingsLoaded = false;
        this._renderApiSettings();
      } else {
        if (resultEl) { resultEl.textContent = data.error || '出错'; resultEl.className = 'api-test-result fail'; }
      }
    } catch (e) {
      if (resultEl) { resultEl.textContent = '出错'; resultEl.className = 'api-test-result fail'; }
    }
  }

  async _testProviderKey(providerId) {
    const keyInput = document.getElementById(`api-${providerId}-key`);
    const resultEl = document.getElementById(`api-${providerId}-result`);
    if (resultEl) { resultEl.textContent = '...'; resultEl.className = 'api-test-result'; }

    // Use input value, or omit to let backend test the saved key
    const apiKey = keyInput ? keyInput.value.trim() : '';
    // [PATCH] 测试也要带端点，否则 custom 会拿着空 base_url 去 probe，必然失败
    const baseInput = document.getElementById(`api-${providerId}-baseurl`);
    const baseUrl = baseInput ? baseInput.value.trim() : '';
    const textInput = document.getElementById(`api-${providerId}-model-text`);
    const selInput = document.getElementById(`api-${providerId}-model`);
    const testModel = (textInput && textInput.value.trim()) || (selInput && selInput.value.trim()) || '';

    try {
      const resp = await fetch('/api/auth/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: providerId,
          ...(apiKey ? { api_key: apiKey } : { use_saved: true }),
          ...(baseUrl ? { base_url: baseUrl } : {}),
          ...(testModel ? { model: testModel } : {}),
        }),
      });
      const data = await resp.json();
      if (data.ok) {
        if (resultEl) { resultEl.textContent = '确定'; resultEl.className = 'api-test-result success'; }
      } else {
        if (resultEl) {
          resultEl.textContent = '失败' + (data.error ? ': ' + String(data.error).slice(0, 40) : '');
          resultEl.className = 'api-test-result fail';
        }
      }
    } catch (e) {
      if (resultEl) { resultEl.textContent = '异常'; resultEl.className = 'api-test-result fail'; }
    }
  }

  async _setDefaultProvider(providerId) {
    const modelInput = document.getElementById(`api-${providerId}-model`);
    const resultEl = document.getElementById(`api-${providerId}-default-result`);
    // [PATCH] 手填框优先于下拉框 —— 下拉框只能列出 /models 端点返回的模型，
    // 很多自建网关根本禁了这个端点，用户只能手填。
    const textInput = document.getElementById(`api-${providerId}-model-text`);
    const model = ((textInput && textInput.value.trim()) || (modelInput && modelInput.value.trim()) || '');

    if (!model) {
      if (resultEl) { resultEl.textContent = '请填写模型名'; resultEl.className = 'api-test-result fail'; }
      return;
    }

    try {
      const resp = await fetch('/api/settings/api', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: providerId, default_model: model }),
      });
      const data = await resp.json();
      if (data.status === 'updated') {
        if (resultEl) { resultEl.textContent = '确定'; resultEl.className = 'api-test-result success'; }
        this._settingsLoaded = false;
        this._renderApiSettings();
      } else {
        if (resultEl) { resultEl.textContent = data.error || '出错'; resultEl.className = 'api-test-result fail'; }
      }
    } catch (e) {
      if (resultEl) { resultEl.textContent = '出错'; resultEl.className = 'api-test-result fail'; }
    }
  }

  async _loadProviderModels(providerId) {
    const select = document.getElementById(`api-${providerId}-model`);
    if (!select || select.dataset.loaded) return;

    const currentValue = select.value;
    select.innerHTML = '<option value="">正在加载模型列表…</option>';

    try {
      const resp = await fetch(`/api/models?provider=${providerId}`);
      const data = await resp.json();
      if (data.models && data.models.length > 0) {
        let html = '<option value="">选择模型…</option>';
        for (const m of data.models) {
          const selected = m.id === currentValue ? ' selected' : '';
          const label = m.name && m.name !== m.id ? `${m.id}  (${m.name})` : m.id;
          html += `<option value="${this._escAttr(m.id)}"${selected}>${this._escAttr(label)}</option>`;
        }
        select.innerHTML = html;
        select.dataset.loaded = '1';
      } else {
        // No models or error — fall back to editable input
        const input = document.createElement('input');
        input.type = 'text';
        input.id = select.id;
        input.className = 'api-key-input';
        input.style.cssText = 'font-size:6px;';
        input.placeholder = data.error || 'Enter model ID...';
        input.value = currentValue;
        select.replaceWith(input);
      }
    } catch {
      select.innerHTML = `<option value="${this._escAttr(currentValue)}">${currentValue || '加载出错'}</option>`;
    }
  }

  // ===== System Crons Settings =====
  async _renderSystemCrons() {
    const container = document.getElementById('system-crons-content');
    if (!container) return;
    container.innerHTML = '<div style="color:var(--text-dim);font-size:7px;padding:6px;">加载中…</div>';
    try {
      const resp = await fetch('/api/system/crons');
      const crons = await resp.json();

      if (!crons.length) {
        container.innerHTML = '<div style="color:var(--text-dim);font-size:7px;padding:6px;">还没有注册系统定时任务。</div>';
        return;
      }

      let html = '<table class="pixel-table" style="width:100%;font-size:6.5px;"><thead><tr>';
      html += '<th>Name</th><th>Interval</th><th>Description</th><th>Runs</th><th>Status</th><th></th>';
      html += '</tr></thead><tbody>';

      for (const c of crons) {
        const statusDot = c.running
          ? '<span class="api-status-dot online"></span>'
          : '<span class="api-status-dot offline"></span>';
        const btnLabel = c.running ? 'Stop' : 'Start';
        const btnAction = c.running ? 'stop' : 'start';
        html += '<tr>' +
          '<td>' + this._escHtml(c.name) + '</td>' +
          '<td><input type="text" class="cron-interval-input" id="cron-interval-' + c.name + '"' +
          ' value="' + this._escHtml(c.interval) + '" style="width:36px;font-size:6px;text-align:center;" /></td>' +
          '<td>' + this._escHtml(c.description) + '</td>' +
          '<td>' + (c.run_count != null ? c.run_count : '-') + '</td>' +
          '<td>' + statusDot + '</td>' +
          '<td>' +
            '<button class="pixel-btn small" onclick="app._toggleSystemCron(\'' + c.name + '\', \'' + btnAction + '\')">' + btnLabel + '</button> ' +
            '<button class="pixel-btn small" onclick="app._updateCronInterval(\'' + c.name + '\')">Set</button>' +
          '</td>' +
        '</tr>';
      }
      html += '</tbody></table>';
      container.innerHTML = html;
    } catch (e) {
      container.innerHTML = '<div style="color:var(--pixel-red);font-size:7px;padding:6px;">错误：' + e.message + '</div>';
    }
  }

  async _toggleSystemCron(name, action) {
    try {
      await fetch('/api/system/crons/' + name + '/' + action, { method: 'POST' });
      this._renderSystemCrons();
    } catch (e) {
      console.error('Toggle system cron failed:', e);
    }
  }

  async _updateCronInterval(name) {
    const input = document.getElementById('cron-interval-' + name);
    if (!input) return;
    const interval = input.value.trim();
    if (!interval) return;
    try {
      const resp = await fetch('/api/system/crons/' + name, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ interval: interval }),
      });
      const result = await resp.json();
      if (result.status === 'error') {
        this._showToast(result.message, 'error');
      } else {
        this._renderSystemCrons();
      }
    } catch (e) {
      console.error('Update cron interval failed:', e);
    }
  }

  _oauthState = null;

  async _startCompanyOAuth() {
    try {
      const resp = await fetch('/api/settings/api/oauth/start', { method: 'POST' });
      const data = await resp.json();
      if (!data.auth_url) return;

      this._oauthState = data.state;
      window.open(data.auth_url, 'anthropic_oauth', 'width=600,height=700');

      // Show the code input box
      const inputDiv = document.getElementById('oauth-code-input');
      if (inputDiv) {
        inputDiv.style.display = 'block';
        document.getElementById('oauth-code-field')?.focus();
      }
      const resultEl = document.getElementById('api-oauth-result');
      if (resultEl) resultEl.textContent = '等待授权码…';
    } catch (e) {
      console.error('Company OAuth error:', e);
    }
  }

  async _submitOAuthCode() {
    const field = document.getElementById('oauth-code-field');
    const resultEl = document.getElementById('api-oauth-result');
    const code = (field?.value || '').trim();
    if (!code) { if (resultEl) resultEl.textContent = '请先粘贴授权码'; return; }

    if (resultEl) resultEl.textContent = '正在换取凭证…';
    try {
      const resp = await fetch('/api/settings/api/oauth/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, state: this._oauthState || '' }),
      });
      const data = await resp.json();
      if (data.status === 'ok') {
        if (resultEl) { resultEl.textContent = '✓ 登录成功'; resultEl.style.color = 'var(--pixel-green)'; }
        this.logEntry('CEO', 'Anthropic OAuth login successful', 'ceo');
        document.getElementById('oauth-code-input').style.display = 'none';
        field.value = '';
      } else {
        if (resultEl) { resultEl.textContent = `✗ ${data.error}`; resultEl.style.color = 'var(--pixel-red)'; }
      }
    } catch (e) {
      if (resultEl) { resultEl.textContent = `✗ ${e.message}`; resultEl.style.color = 'var(--pixel-red)'; }
    }
  }

  // ===== Operations Dashboard =====
  openDashboard() {
    const modal = document.getElementById('dashboard-modal');
    modal.classList.remove('hidden');
    this._renderDashboard();
  }

  closeDashboard() {
    document.getElementById('dashboard-modal').classList.add('hidden');
  }

  _renderDashboard() {
    const content = document.getElementById('dashboard-content');
    const state = window.officeRenderer?.state;
    if (!state) {
      content.innerHTML = '<div style="color:var(--text-dim);font-size:7px;">暂无数据</div>';
      return;
    }

    const employees = state.employees || [];
    const exEmployees = state.ex_employees || [];
    const tools = state.tools || [];
    const rooms = state.meeting_rooms || [];
    const tasks = state.active_tasks || [];
    const freeRooms = rooms.filter(r => !r.is_booked).length;

    // Calculate stats
    const workingCount = employees.filter(e => e.status === 'working').length;
    const idleCount = employees.filter(e => e.status === 'idle').length;
    const meetingCount = employees.filter(e => e.status === 'in_meeting').length;

    // Department breakdown
    const depts = {};
    for (const e of employees) {
      const d = e.department || 'Unassigned';
      depts[d] = (depts[d] || 0) + 1;
    }

    // Performance distribution
    let perf375 = 0, perf350 = 0, perf325 = 0;
    for (const e of employees) {
      const hist = e.performance_history || [];
      if (hist.length > 0) {
        const latest = hist[hist.length - 1].score;
        if (latest === 3.75) perf375++;
        else if (latest === 3.5) perf350++;
        else perf325++;
      }
    }

    content.innerHTML = `
      <div class="dash-section">
        <div class="dash-title">员工总览</div>
        <div class="dash-stats">
          <div class="dash-stat"><span class="dash-num">${employees.length}</span><span class="dash-label">在职</span></div>
          <div class="dash-stat"><span class="dash-num">${exEmployees.length}</span><span class="dash-label">已离职</span></div>
          <div class="dash-stat"><span class="dash-num" style="color:var(--pixel-green);">${workingCount}</span><span class="dash-label">工作中</span></div>
          <div class="dash-stat"><span class="dash-num" style="color:var(--pixel-gray);">${idleCount}</span><span class="dash-label">空闲</span></div>
          <div class="dash-stat"><span class="dash-num" style="color:var(--pixel-cyan);">${meetingCount}</span><span class="dash-label">会议中</span></div>
        </div>
      </div>
      <div class="dash-section">
        <div class="dash-title">设备与会议室</div>
        <div class="dash-stats">
          <div class="dash-stat"><span class="dash-num">${tools.length}</span><span class="dash-label">工具</span></div>
          <div class="dash-stat"><span class="dash-num">${rooms.length}</span><span class="dash-label">会议室</span></div>
          <div class="dash-stat"><span class="dash-num" style="color:var(--pixel-green);">${freeRooms}</span><span class="dash-label">可用</span></div>
        </div>
      </div>
      <div class="dash-section">
        <div class="dash-title">任务状态</div>
        <div class="dash-stats">
          <div class="dash-stat"><span class="dash-num">${tasks.filter(t => t.status === 'running').length}</span><span class="dash-label">运行中</span></div>
          <div class="dash-stat"><span class="dash-num">${tasks.filter(t => t.status === 'queued').length}</span><span class="dash-label">排队中</span></div>
        </div>
      </div>
      <div class="dash-section">
        <div class="dash-title">部门分布</div>
        <div class="dash-dept-list">
          ${Object.entries(depts).map(([d, c]) => `<div class="dash-dept-item"><span>${zhDept(d)}</span><span>${c}</span></div>`).join('')}
        </div>
      </div>
      <div class="dash-section">
        <div class="dash-title">绩效分布</div>
        <div class="dash-stats">
          <div class="dash-stat"><span class="dash-num" style="color:var(--pixel-green);">${perf375}</span><span class="dash-label">3.75 优秀</span></div>
          <div class="dash-stat"><span class="dash-num" style="color:var(--pixel-yellow);">${perf350}</span><span class="dash-label">3.5 合格</span></div>
          <div class="dash-stat"><span class="dash-num" style="color:var(--pixel-red);">${perf325}</span><span class="dash-label">3.25 待改进</span></div>
        </div>
      </div>
    `;

    // Fetch cost data asynchronously and append
    fetch('/api/dashboard/costs').then(r => r.json()).then(data => {
      let costHtml = '';
      // Section 1: Grand total (project + overhead combined)
      const t = data.total || {};
      const grandTotal = data.grand_total_usd || 0;
      const oh = data.overhead || {};
      const projectCost = t.cost_usd || 0;
      const overheadCost = oh.total_cost_usd || 0;
      costHtml += `
        <div class="dash-section">
          <div class="dash-title">\u{1F4B0} 成本总览 <span style="font-size:5px;color:var(--text-dim);">（估算值，最终以实际计费为准）</span></div>
          <div class="dash-stats">
            <div class="dash-stat"><span class="dash-num" style="color:var(--pixel-yellow);">$${grandTotal.toFixed(3)}</span><span class="dash-label">总计</span></div>
            <div class="dash-stat"><span class="dash-num">$${projectCost.toFixed(3)}</span><span class="dash-label">项目</span></div>
            <div class="dash-stat"><span class="dash-num">$${overheadCost.toFixed(3)}</span><span class="dash-label">开销</span></div>
          </div>
          <div class="dash-stats" style="margin-top:4px;">
            <div class="dash-stat"><span class="dash-num">${((t.total_tokens || 0) / 1000).toFixed(1)}k</span><span class="dash-label">项目 Token</span></div>
            <div class="dash-stat"><span class="dash-num">${(((oh.total_input_tokens || 0) + (oh.total_output_tokens || 0)) / 1000).toFixed(1)}k</span><span class="dash-label">开销 Token</span></div>
          </div>
        </div>`;

      // Section 2: Overhead by category
      const cats = oh.by_category || {};
      if (Object.keys(cats).length) {
        const catLabels = {oneonone:'一对一面谈', meeting:'会议', routine:'日常例行', interview:'面试', agent_task:'Agent 任务', history_compress:'历史压缩', completion_check:'完成度检查', nickname_gen:'昵称生成', remote_worker:'远程员工'}
        costHtml += `
          <div class="dash-section">
            <div class="dash-title">\u{1F4B0} 按类别开销</div>
            <table class="dash-cost-table">
              <tr><th>类别</th><th>金额（USD）</th><th>输入 Token</th><th>输出 Token</th></tr>
              ${Object.entries(cats).sort((a,b) => b[1].cost_usd - a[1].cost_usd).map(([c, v]) =>
                `<tr><td>${catLabels[c] || c}</td><td>$${v.cost_usd.toFixed(3)}</td><td>${(v.input_tokens/1000).toFixed(1)}k</td><td>${(v.output_tokens/1000).toFixed(1)}k</td></tr>`
              ).join('')}
            </table>
          </div>`;
      }

      // Section 3: Per-department costs
      const deptCosts = data.by_department || {};
      if (Object.keys(deptCosts).length) {
        costHtml += `
          <div class="dash-section">
            <div class="dash-title">\u{1F4B0} 按部门成本</div>
            <table class="dash-cost-table">
              <tr><th>Department</th><th>USD</th><th>Tokens</th></tr>
              ${Object.entries(deptCosts).map(([d, v]) =>
                `<tr><td>${d}</td><td>$${v.cost_usd.toFixed(3)}</td><td>${(v.total_tokens/1000).toFixed(1)}k</td></tr>`
              ).join('')}
            </table>
          </div>`;
      }

      // Section 4: Recent 10 projects costs
      const projects = data.recent_projects || [];
      if (projects.length) {
        costHtml += `
          <div class="dash-section">
            <div class="dash-title">\u{1F4B0} 近期项目成本</div>
            <table class="dash-cost-table">
              <tr><th>Project</th><th>USD</th><th>Tokens</th><th>Status</th></tr>
              ${projects.map(p =>
                `<tr><td title="${p.project_id}">${p.task || p.project_id}</td><td>$${(p.cost_usd||0).toFixed(3)}</td><td>${((p.total_tokens||0)/1000).toFixed(1)}k</td><td>${p.status}</td></tr>`
              ).join('')}
            </table>
          </div>`;
      }

      content.insertAdjacentHTML('beforeend', costHtml);
    }).catch(err => console.error('[loadCostPanel] failed:', err));
  }

  // ===== Company Culture =====
  openCompanyCulture() {
    document.getElementById('company-culture-modal').classList.remove('hidden');
    this._renderCompanyCulture();
  }

  closeCompanyCulture() {
    document.getElementById('company-culture-modal').classList.add('hidden');
  }

  _renderCompanyCulture() {
    const list = document.getElementById('company-culture-list');
    list.innerHTML = '<div style="color:var(--text-dim);font-size:7px;padding:12px;">加载中…</div>';
    fetch('/api/company-culture')
      .then(r => r.json())
      .then(data => {
        const items = data.items || data || [];
        if (!items.length) {
          list.innerHTML = '<div style="color:var(--text-dim);font-size:7px;padding:12px;">还没有企业文化条目，CEO 可以在上方添加。</div>';
          return;
        }
        list.innerHTML = items.map((item, idx) => {
          const date = item.created_at ? new Date(item.created_at).toLocaleDateString('zh-CN') : '';
          return `
            <div class="company-culture-card">
              <div class="company-culture-card-num">${idx + 1}</div>
              <div class="company-culture-card-content">${this._escapeHtml(item.content)}</div>
              <div class="company-culture-card-meta">
                <span class="company-culture-card-date">${date}</span>
                <button class="company-culture-delete-btn" data-index="${idx}" title="Delete">✕</button>
              </div>
            </div>`;
        }).join('');
        // Bind delete buttons
        list.querySelectorAll('.company-culture-delete-btn').forEach(btn => {
          btn.addEventListener('click', () => this.removeCultureItem(parseInt(btn.dataset.index)));
        });
      })
      .catch(err => {
        console.error('[loadCulture] failed:', err);
        list.innerHTML = '<div style="color:var(--text-dim);font-size:7px;padding:12px;">企业文化加载失败。</div>';
      });
  }

  addCultureItem() {
    const input = document.getElementById('company-culture-input');
    const content = input.value.trim();
    if (!content) return;

    const btn = document.getElementById('company-culture-add-btn');
    btn.disabled = true;

    fetch('/api/company-culture', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    })
      .then(r => r.json())
      .then(data => {
        if (data.error) {
          this.logEntry('系统', `Add failed: ${data.error}`, 'system');
        } else {
          this.logEntry('CEO', `Company culture added: ${content.slice(0, 40)}`, 'ceo');
          input.value = '';
          // State will be refreshed via WebSocket push
        }
      })
      .catch(err => this.logEntry('系统', `错误：${err.message}`, 'system'))
      .finally(() => { btn.disabled = false; });
  }

  removeCultureItem(index) {
    fetch(`/api/company-culture/${index}`, { method: 'DELETE' })
      .then(r => r.json())
      .then(data => {
        if (data.error) {
          this.logEntry('系统', `Delete failed: ${data.error}`, 'system');
        } else {
          this.logEntry('CEO', `Company culture removed: ${data.removed?.content?.slice(0, 40) || ''}`, 'ceo');
          // State will be refreshed via WebSocket push
        }
      })
      .catch(err => this.logEntry('系统', `错误：${err.message}`, 'system'));
  }

  // ===== Company Direction =====
  openCompanyDirection() {
    const modal = document.getElementById('company-direction-modal');
    const input = document.getElementById('company-direction-input');
    modal.classList.remove('hidden');
    // Load current direction
    fetch('/api/company/direction')
      .then(r => r.json())
      .then(data => {
        input.value = data.direction || '';
        this._renderCurrentDirection(data.direction || '');
      })
      .catch(err => { console.error('[addCultureItem] failed:', err); input.value = ''; });
  }

  closeCompanyDirection() {
    document.getElementById('company-direction-modal').classList.add('hidden');
  }

  saveCompanyDirection() {
    const input = document.getElementById('company-direction-input');
    const direction = input.value.trim();
    const btn = document.getElementById('company-direction-save-btn');
    btn.disabled = true;

    fetch('/api/company/direction', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ direction }),
    })
      .then(r => r.json())
      .then(data => {
        if (data.error) {
          this.logEntry('系统', `Save failed: ${data.error}`, 'system');
        } else {
          this.logEntry('CEO', `Company direction updated`, 'ceo');
          this._renderCurrentDirection(direction);
        }
      })
      .catch(err => this.logEntry('系统', `错误：${err.message}`, 'system'))
      .finally(() => { btn.disabled = false; });
  }

  enrichCompanyDirection() {
    const input = document.getElementById('company-direction-input');
    const draft = input.value.trim();
    const btn = document.getElementById('company-direction-enrich-btn');
    if (!draft) {
      this.logEntry('系统', 'Please write a draft direction first.', 'system');
      return;
    }
    if (!this._checkCooldown('enrichDirection')) return;
    btn.disabled = true;
    btn.textContent = '⏳ 发送中…';

    const task = `The CEO has drafted a company direction statement. Please polish and expand it into a complete corporate positioning description, preserving the core message while adding strategic vision, target market, core competencies, and other dimensions. Once polished, dispatch to COO to save via deposit_company_knowledge(category="direction").\n\nDraft content:\n${draft}`;

    const formData = new FormData();
    formData.append('task', task);
    fetch('/api/ceo/task', {
      method: 'POST',
      body: formData,
    })
      .then(r => r.json())
      .then(data => {
        if (data.error) {
          this.logEntry('系统', `Enrich failed: ${data.error}`, 'system');
        } else {
          this.logEntry('CEO', `Direction polish task sent to EA`, 'ceo');
        }
      })
      .catch(err => this.logEntry('系统', `错误：${err.message}`, 'system'))
      .finally(() => {
        btn.disabled = false;
        btn.innerHTML = '&#10024; 润色 / 扩写';
      });
  }

  _renderCurrentDirection(text) {
    const el = document.getElementById('company-direction-current');
    if (!text) {
      el.style.display = 'none';
      return;
    }
    el.style.display = 'block';
    el.textContent = text;
  }

  // ===== CEO Task File Upload =====
  _handleTaskFileSelect(files) {
    for (const file of files) {
      const reader = new FileReader();
      reader.onload = (e) => {
        let type = 'file';
        if (file.type.startsWith('image/')) type = 'image';
        else if (file.type.startsWith('video/')) type = 'video';
        this._taskPendingFiles.push({
          name: file.name,
          type,
          dataUrl: e.target.result,
          file: file,
        });
        this._updateTaskPreviewBar();
      };
      reader.readAsDataURL(file);
    }
  }

  _updateTaskPreviewBar() {
    const bar = document.getElementById('task-preview-bar');
    if (!bar) return;
    if (!this._taskPendingFiles.length) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }
    bar.classList.remove('hidden');
    bar.innerHTML = '';
    this._taskPendingFiles.forEach((f, idx) => {
      const item = document.createElement('div');
      item.className = 'chat-preview-item';
      if (f.type === 'image') {
        item.innerHTML = `<img class="chat-preview-thumb" src="${f.dataUrl}" alt="${f.name}" />`;
      } else if (f.type === 'video') {
        item.innerHTML = `<div class="chat-preview-file">🎬<br>${f.name.substring(0, 8)}</div>`;
      } else {
        item.innerHTML = `<div class="chat-preview-file">📄<br>${f.name.substring(0, 8)}</div>`;
      }
      const removeBtn = document.createElement('button');
      removeBtn.className = 'chat-preview-remove';
      removeBtn.textContent = '×';
      removeBtn.onclick = () => {
        this._taskPendingFiles.splice(idx, 1);
        this._updateTaskPreviewBar();
      };
      item.appendChild(removeBtn);
      bar.appendChild(item);
    });
  }

  // ===== 1-on-1 File Upload =====
  _handleOneononeFileSelect(files) {
    if (!this._oneononePendingFiles) this._oneononePendingFiles = [];
    for (const file of files) {
      const reader = new FileReader();
      reader.onload = (e) => {
        let type = 'file';
        if (file.type.startsWith('image/')) type = 'image';
        else if (file.type.startsWith('video/')) type = 'video';
        this._oneononePendingFiles.push({
          name: file.name,
          type,
          dataUrl: e.target.result,
          file: file,
        });
        this._updateOneononePreviewBar();
      };
      reader.readAsDataURL(file);
    }
  }

  _updateOneononePreviewBar() {
    const bar = document.getElementById('oneonone-preview-bar');
    if (!this._oneononePendingFiles || !this._oneononePendingFiles.length) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }
    bar.classList.remove('hidden');
    bar.innerHTML = '';
    this._oneononePendingFiles.forEach((f, idx) => {
      const item = document.createElement('div');
      item.className = 'chat-preview-item';
      if (f.type === 'image') {
        item.innerHTML = `<img class="chat-preview-thumb" src="${f.dataUrl}" alt="${f.name}" />`;
      } else {
        item.innerHTML = `<div class="chat-preview-file">📄<br>${f.name.substring(0, 8)}</div>`;
      }
      const removeBtn = document.createElement('button');
      removeBtn.className = 'chat-preview-remove';
      removeBtn.textContent = '×';
      removeBtn.onclick = () => {
        this._oneononePendingFiles.splice(idx, 1);
        this._updateOneononePreviewBar();
      };
      item.appendChild(removeBtn);
      bar.appendChild(item);
    });
  }

  async _uploadOneononeFiles() {
    if (!this._oneononePendingFiles || !this._oneononePendingFiles.length) return [];
    const uploaded = [];
    for (const f of this._oneononePendingFiles) {
      const formData = new FormData();
      formData.append('file', f.file);
      try {
        const resp = await fetch('/api/upload', { method: 'POST', body: formData });
        const data = await resp.json();
        uploaded.push({
          path: data.path,
          filename: data.filename,
          type: f.type,
          content_type: data.content_type || '',
        });
      } catch (err) {
        console.error('Upload failed:', err);
      }
    }
    this._oneononePendingFiles = [];
    this._updateOneononePreviewBar();
    return uploaded;
  }

  // ===== CEO Console File Upload (queued, dispatched with the next message) =====
  _handleCeoFileSelect(files) {
    if (!this._ceoPendingFiles) this._ceoPendingFiles = [];
    for (const file of files) {
      const reader = new FileReader();
      reader.onload = (e) => {
        let type = 'file';
        if (file.type.startsWith('image/')) type = 'image';
        else if (file.type.startsWith('video/')) type = 'video';
        this._ceoPendingFiles.push({
          name: file.name,
          type,
          dataUrl: e.target.result,
          file,
        });
        this._updateCeoPreviewBar();
      };
      reader.readAsDataURL(file);
    }
  }

  _updateCeoPreviewBar() {
    const bar = document.getElementById('ceo-preview-bar');
    if (!bar) return;
    if (!this._ceoPendingFiles || !this._ceoPendingFiles.length) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }
    bar.classList.remove('hidden');
    bar.innerHTML = '';
    this._ceoPendingFiles.forEach((f, idx) => {
      const item = document.createElement('div');
      item.className = 'chat-preview-item';
      if (f.type === 'image') {
        item.innerHTML = `<img class="chat-preview-thumb" src="${f.dataUrl}" alt="${this._escapeHtml(f.name)}" />`;
      } else if (f.type === 'video') {
        item.innerHTML = `<div class="chat-preview-file">\u{1F3AC}<br>${this._escapeHtml(f.name.substring(0, 12))}</div>`;
      } else {
        item.innerHTML = `<div class="chat-preview-file">\u{1F4C4}<br>${this._escapeHtml(f.name.substring(0, 12))}</div>`;
      }
      const removeBtn = document.createElement('button');
      removeBtn.className = 'chat-preview-remove';
      removeBtn.textContent = '×';
      removeBtn.title = `移除 ${f.name}`;
      removeBtn.onclick = () => {
        this._ceoPendingFiles.splice(idx, 1);
        this._updateCeoPreviewBar();
      };
      item.appendChild(removeBtn);
      bar.appendChild(item);
    });
  }

  async _uploadCeoPendingFiles(projectId = '') {
    if (!this._ceoPendingFiles || !this._ceoPendingFiles.length) return [];
    const uploaded = [];
    const url = projectId
      ? `/api/upload?project_id=${encodeURIComponent(projectId)}`
      : '/api/upload';
    for (const f of this._ceoPendingFiles) {
      const formData = new FormData();
      formData.append('file', f.file, f.name);
      try {
        const resp = await fetch(url, { method: 'POST', body: formData });
        const data = await resp.json();
        if (data.path) {
          uploaded.push({
            path: data.path,
            filename: data.filename || f.name,
            content_type: data.content_type || '',
          });
        }
      } catch (err) {
        console.error('CEO upload failed:', err);
      }
    }
    this._ceoPendingFiles = [];
    this._updateCeoPreviewBar();
    return uploaded;
  }

  _attachPendingFilesToFormData(formData) {
    if (!this._ceoPendingFiles || !this._ceoPendingFiles.length) return;
    for (const f of this._ceoPendingFiles) {
      formData.append('files', f.file, f.name);
    }
    this._ceoPendingFiles = [];
    this._updateCeoPreviewBar();
  }

  // ===== Tool Detail — Dynamic Section Renderer Framework =====
  //
  // Each tool's definition returns a `sections` array from the backend.
  // Sections are typed objects: { type: "oauth"|"env_vars"|"info"|"files"|..., ...data }
  // The frontend renderer registry maps type → render function.
  // To add a new section type: add one entry to _toolSectionRenderers.

  /** Section renderer registry — type → (toolId, section, escHtml) → HTML string */
  _toolSectionRenderers = {
    /** OAuth login/credentials section */
    oauth: (toolId, s, esc) => {
      const title = s.title || 'OAuth';
      const credsFormId = `tool-oauth-creds-${toolId.replace(/\W/g, '')}`;
      // Help text for obtaining credentials
      const redirectHint = s.redirect_uri ? `<div style="margin-bottom:4px;font-size:6px;color:#ccc;">回调地址（Redirect URI）：<code style="user-select:all;color:#f0c040;">${esc(s.redirect_uri)}</code></div>` : '';
      const helpHtml = s.credentials_help_text ? `
        <div style="margin-bottom:4px;font-size:6px;color:#aaa;">
          ${esc(s.credentials_help_text)}${s.credentials_help_url ? ` <a href="${esc(s.credentials_help_url)}" target="_blank" rel="noopener" style="color:#6af;">获取凭证 &rarr;</a>` : ''}
        </div>${redirectHint}` : redirectHint;
      // Credentials form (shared across states — collapsible when already configured)
      const credsForm = `
        ${helpHtml}
        <div id="${credsFormId}" class="tool-oauth-creds-form" ${s.has_credentials ? 'style="display:none;"' : ''}>
          <div style="margin-bottom:4px;color:#888;font-size:6px;">
            <code>${esc(s.client_id_env)}</code> / <code>${esc(s.client_secret_env)}</code>
          </div>
          <input type="text" id="tool-oauth-client-id" placeholder="客户端 ID" class="tool-oauth-input" />
          <input type="password" id="tool-oauth-client-secret" placeholder="客户端密钥" class="tool-oauth-input" />
          <button class="pixel-btn small" onclick="window.app._toolAction('credentials','${esc(toolId)}')">Save</button>
        </div>`;

      if (!s.has_credentials) {
        return `
          <div class="tool-section">
            <div class="tool-section-title">${esc(title)}</div>
            <div class="tool-section-body">
              <div class="tool-oauth-status disconnected">未配置 —— 需要填写凭证</div>
              ${credsForm}
            </div>
          </div>`;
      }
      const preview = s.client_id_preview ? `<span style="color:#666;font-size:6px;margin-left:6px;">Client ID: ${esc(s.client_id_preview)}</span>` : '';
      const editBtn = `<span class="tool-oauth-edit" onclick="document.getElementById('${credsFormId}').style.display=document.getElementById('${credsFormId}').style.display==='none'?'block':'none'">Edit</span>`;
      if (!s.is_authorized) {
        return `
          <div class="tool-section">
            <div class="tool-section-title">${esc(title)}</div>
            <div class="tool-section-body">
              <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
                <div class="tool-oauth-status disconnected" style="margin:0;">未连接${preview}</div>
                ${editBtn}
              </div>
              <button class="pixel-btn" onclick="window.app._toolAction('login','${esc(toolId)}')">Login with ${esc(s.service_name)}</button>
              ${credsForm}
            </div>
          </div>`;
      }
      return `
        <div class="tool-section">
          <div class="tool-section-title">${esc(title)}</div>
          <div class="tool-section-body">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
              <div class="tool-oauth-status connected" style="margin:0;">Connected${preview}</div>
              <div>${editBtn} <button class="pixel-btn small" onclick="window.app._toolAction('logout','${esc(toolId)}')">Disconnect</button></div>
            </div>
            ${credsForm}
          </div>
        </div>`;
    },

    /** Environment variable configuration */
    env_vars: (toolId, s, esc) => {
      const title = s.title || 'Environment Variables';
      const helpHtml = s.credentials_help_text ? `
        <div style="margin-bottom:4px;font-size:6px;color:#aaa;">
          ${esc(s.credentials_help_text)}${s.credentials_help_url ? ` <a href="${esc(s.credentials_help_url)}" target="_blank" rel="noopener" style="color:#6af;">获取 API Key &rarr;</a>` : ''}
        </div>` : '';
      const vars = s.vars || [];
      const inputs = vars.map((v, i) => {
        const inputType = v.secret ? 'password' : 'text';
        const statusDot = v.is_set ? '<span style="color:#4caf50;" title="已设置">&#9679;</span>' : '<span style="color:#ff9800;" title="未设置">&#9675;</span>';
        // For secret fields, show placeholder hint; for non-secret, show actual value
        const displayVal = v.secret ? '' : (v.value || '');
        const placeholder = v.secret && v.is_set ? '(configured — enter new value to update)' : (v.placeholder || v.name);
        return `<div style="margin-bottom:3px;">
          <label style="font-size:6px;color:#888;">${statusDot} ${esc(v.label || v.name)}</label>
          <input type="${inputType}" id="tool-env-${i}" placeholder="${esc(placeholder)}"
                 value="${esc(displayVal)}" class="tool-oauth-input" data-env-name="${esc(v.name)}" />
        </div>`;
      }).join('');
      return `
        <div class="tool-section">
          <div class="tool-section-title">${esc(title)}</div>
          <div class="tool-section-body">
            ${helpHtml}
            ${inputs}
            <button class="pixel-btn small" onclick="window.app._toolAction('save_env','${esc(toolId)}')">Save</button>
          </div>
        </div>`;
    },

    /** Read-only info / status display */
    info: (toolId, s, esc) => {
      const title = s.title || 'Info';
      const items = (s.items || []).map(item =>
        `<div class="tool-info-row"><span class="tool-info-label">${esc(item.label)}:</span> <span>${esc(item.value)}</span></div>`
      ).join('');
      return `
        <div class="tool-section">
          <div class="tool-section-title">${esc(title)}</div>
          <div class="tool-section-body">${items || '<span class="empty-hint">暂无信息</span>'}</div>
        </div>`;
    },

    /** Allowed users / access control */
    access: (toolId, s, esc) => {
      const title = s.title || 'Access Control';
      const users = s.allowed_users || [];
      const mode = users.length === 0 && s.open_access ? 'Open to all employees' : `${users.length} employee(s)`;
      const list = users.map(u => `<span class="perm-tag">${esc(u.name || u.id)}</span>`).join(' ');
      return `
        <div class="tool-section">
          <div class="tool-section-title">${esc(title)}</div>
          <div class="tool-section-body">
            <div style="font-size:7px;margin-bottom:4px;">${esc(mode)}</div>
            ${list}
          </div>
        </div>`;
    },

    /** Email templates management */
    templates: (toolId, s, esc) => {
      const templates = s.templates || [];
      if (!templates.length) {
        return `
          <div class="tool-section">
            <div class="tool-section-title">${esc(s.title || 'Templates')}</div>
            <div class="tool-section-body">
              <span class="empty-hint">暂无模板</span>
              <button class="pixel-btn small" style="margin-top:4px;" onclick="window.app._templateNew('${esc(toolId)}','${esc(s.templates_dir || 'templates')}')">+ New Template</button>
            </div>
          </div>`;
      }
      const items = templates.map(t => `
        <div class="tool-template-item" style="display:flex;justify-content:space-between;align-items:center;padding:3px 0;border-bottom:1px solid #333;">
          <div>
            <span style="font-size:7px;color:#e0e0e0;">${esc(t.name)}</span>
            <span style="font-size:6px;color:#888;margin-left:4px;">${esc(t.description || '')}</span>
          </div>
          <div>
            <button class="pixel-btn small" onclick="window.app._templateOpen('${esc(toolId)}','${esc(t.filename)}')">Edit</button>
            <button class="pixel-btn small" style="color:#f44;" onclick="window.app._templateDelete('${esc(toolId)}','${esc(t.filename)}')">Del</button>
          </div>
        </div>
      `).join('');
      return `
        <div class="tool-section">
          <div class="tool-section-title">${esc(s.title || 'Templates')}</div>
          <div class="tool-section-body">
            ${items}
            <button class="pixel-btn small" style="margin-top:4px;" onclick="window.app._templateNew('${esc(toolId)}','${esc(s.templates_dir || 'templates')}')">+ New Template</button>
          </div>
        </div>`;
    },

    /** File listing */
    files: (toolId, s, esc) => {
      const files = s.files || [];
      if (!files.length) return '';
      return `
        <div class="tool-section">
          <div class="tool-section-title">${s.title || 'Files'}</div>
          <div class="tool-section-body">
            <ul class="tool-file-list">${files.map(f => `<li>${esc(f)}</li>`).join('')}</ul>
          </div>
        </div>`;
    },

    /** Raw YAML definition */
    definition: (toolId, s, esc) => {
      return `
        <div class="tool-section">
          <div class="tool-section-title">${s.title || 'Definition'}</div>
          <div class="tool-section-body">
            <pre class="tool-yaml-content">${esc(s.content || '')}</pre>
          </div>
        </div>`;
    },
  };

  async openToolList() {
    const modal = document.getElementById('tool-list-modal');
    const body = document.getElementById('tool-list-body');
    body.innerHTML = '<span class="empty-hint">加载中…</span>';
    modal.classList.remove('hidden');

    try {
      const tools = await fetch('/api/tools').then(r => r.json());
      if (tools.length === 0) {
        body.innerHTML = '<span class="empty-hint">还没有注册工具</span>';
      } else {
        body.innerHTML = tools.map(t => `
          <div class="tool-list-item" onclick="window.app.openToolDetail('${this._escapeHtml(t.id)}')">
            ${t.has_icon ? `<img src="/api/tools/${encodeURIComponent(t.id)}/icon" class="tool-list-icon" />` : '<span class="tool-list-no-icon">&#128295;</span>'}
            <div class="tool-list-info">
              <div class="tool-list-name">${this._escapeHtml(t.name)}</div>
              <div class="tool-list-desc">${this._escapeHtml(t.description || '')}</div>
            </div>
          </div>
        `).join('');
      }
    } catch (e) {
      body.innerHTML = '<span class="empty-hint">工具加载失败</span>';
    }
  }

  async openToolDetail(toolId) {
    const res = await fetch(`/api/tools/${encodeURIComponent(toolId)}/definition`);
    if (!res.ok) return;
    const data = await res.json();
    const body = document.getElementById('tool-list-body');
    const esc = (t) => this._escapeHtml(t);

    // Render all sections dynamically
    const sections = (data.sections || []);
    const sectionsHtml = sections.map(s => {
      const renderer = this._toolSectionRenderers[s.type];
      if (!renderer) return `<div class="tool-section"><div class="tool-section-title">${esc(s.type)}</div><div class="tool-section-body"><span class="empty-hint">Unknown section type: ${esc(s.type)}</span></div></div>`;
      return renderer(toolId, s, esc);
    }).join('');

    body.innerHTML = `
      <button class="btn-back" onclick="window.app.openToolList()">&larr; 返回</button>
      <div class="tool-detail">
        <div class="tool-detail-header">
          ${data.has_icon ? `<img src="/api/tools/${encodeURIComponent(toolId)}/icon" class="tool-detail-icon" />` : ''}
          <div>
            <h3>${esc(data.name)}</h3>
            <p>${esc(data.description || '')}</p>
          </div>
        </div>
        ${sectionsHtml}
      </div>
    `;
  }

  /** Unified tool action dispatcher — called from section renderers */
  async _toolAction(action, toolId) {
    const esc = encodeURIComponent(toolId);
    switch (action) {
      case 'login': {
        const res = await fetch(`/api/tools/${esc}/oauth/login`, { method: 'POST' });
        const data = await res.json();
        if (data.auth_url) {
          window.open(data.auth_url, '_blank', 'width=600,height=700');
          setTimeout(() => this.openToolDetail(toolId), 5000);
        } else {
          this._showToast(data.message || 'OAuth login failed', 'error');
        }
        break;
      }
      case 'logout': {
        if (!confirm('Disconnect OAuth for this tool?')) return;
        await fetch(`/api/tools/${esc}/oauth/logout`, { method: 'POST' });
        this.openToolDetail(toolId);
        break;
      }
      case 'credentials': {
        const clientId = document.getElementById('tool-oauth-client-id')?.value || '';
        const clientSecret = document.getElementById('tool-oauth-client-secret')?.value || '';
        if (!clientId || !clientSecret) { this._showToast('客户端 ID 和客户端密钥都必须填写', 'error'); return; }
        const res = await fetch(`/api/tools/${esc}/oauth/credentials`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client_id: clientId, client_secret: clientSecret }),
        });
        const data = await res.json();
        if (data.status === 'ok') this.openToolDetail(toolId);
        else this._showToast(data.message || '失败', 'error');
        break;
      }
      case 'save_env': {
        const inputs = document.querySelectorAll('[data-env-name]');
        const vars = {};
        inputs.forEach(el => { vars[el.dataset.envName] = el.value; });
        const res = await fetch(`/api/tools/${esc}/env`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(vars),
        });
        const data = await res.json();
        if (data.status === 'ok') this.openToolDetail(toolId);
        else this._showToast(data.message || '失败', 'error');
        break;
      }
    }
  }

  // --- Template management ---

  async _templateOpen(toolId, filename) {
    const esc = encodeURIComponent;
    const res = await fetch(`/api/tools/${esc(toolId)}/templates/${esc(filename)}`);
    if (!res.ok) { this._showToast('Failed to load template', 'error'); return; }
    const data = await res.json();
    const body = document.getElementById('tool-list-body');
    const escH = (t) => this._escapeHtml(t);
    body.innerHTML = `
      <button class="btn-back" onclick="window.app.openToolDetail('${escH(toolId)}')">&larr; Back</button>
      <div style="padding:4px;">
        <h3 style="font-size:8px;margin:4px 0;">${escH(filename)}</h3>
        <textarea id="template-editor" style="width:100%;min-height:200px;background:#1a1a2e;color:#e0e0e0;border:1px solid #444;font-family:monospace;font-size:7px;padding:4px;resize:vertical;">${escH(data.content || '')}</textarea>
        <div style="margin-top:4px;display:flex;gap:4px;">
          <button class="pixel-btn" onclick="window.app._templateSave('${escH(toolId)}','${escH(filename)}')">Save</button>
          <button class="pixel-btn small" onclick="window.app.openToolDetail('${escH(toolId)}')">取消</button>
        </div>
      </div>`;
  }

  async _templateSave(toolId, filename) {
    const content = document.getElementById('template-editor')?.value || '';
    if (!content.trim()) { this._showToast('Template cannot be empty', 'error'); return; }
    const esc = encodeURIComponent;
    const res = await fetch(`/api/tools/${esc(toolId)}/templates/${esc(filename)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    });
    const data = await res.json();
    if (data.status === 'ok') this.openToolDetail(toolId);
    else this._showToast(data.message || 'Save failed', 'error');
  }

  async _templateDelete(toolId, filename) {
    if (!confirm(`Delete template "${filename}"?`)) return;
    const esc = encodeURIComponent;
    const res = await fetch(`/api/tools/${esc(toolId)}/templates/${esc(filename)}`, { method: 'DELETE' });
    const data = await res.json();
    if (data.status === 'ok') this.openToolDetail(toolId);
    else this._showToast(data.message || 'Delete failed', 'error');
  }

  _templateNew(toolId, templatesDir) {
    const filename = prompt('Template filename (e.g. my_template.md):');
    if (!filename) return;
    // Open editor with empty content
    const body = document.getElementById('tool-list-body');
    const esc = (t) => this._escapeHtml(t);
    const defaultContent = `---\nname: ${filename.replace(/\.\w+$/, '')}\ndescription: \nvariables: []\n---\n\nSubject: \n\n`;
    body.innerHTML = `
      <button class="btn-back" onclick="window.app.openToolDetail('${esc(toolId)}')">&larr; Back</button>
      <div style="padding:4px;">
        <h3 style="font-size:8px;margin:4px 0;">New: ${esc(filename)}</h3>
        <textarea id="template-editor" style="width:100%;min-height:200px;background:#1a1a2e;color:#e0e0e0;border:1px solid #444;font-family:monospace;font-size:7px;padding:4px;resize:vertical;">${esc(defaultContent)}</textarea>
        <div style="margin-top:4px;display:flex;gap:4px;">
          <button class="pixel-btn" onclick="window.app._templateSave('${esc(toolId)}','${esc(filename)}')">Create</button>
          <button class="pixel-btn small" onclick="window.app.openToolDetail('${esc(toolId)}')">取消</button>
        </div>
      </div>`;
  }

  /** Show a simple alert modal. htmlContent must be pre-sanitized (use _escapeHtml). */
  _showAlertModal(title, textContent) {
    // Legacy shim — renders plain text (HTML tags shown literally in xterm)
    this._showXtermAlert(title, [textContent]);
  }

  _showXtermAlert(title, lines) {
    let overlay = document.getElementById('alert-modal-overlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'alert-modal-overlay';
      overlay.className = 'modal-overlay';
      overlay.innerHTML = `
        <div class="modal-content alert-modal-content">
          <div class="modal-header">
            <h3 class="pixel-title" id="alert-modal-title"></h3>
            <button class="modal-close" id="alert-modal-close">\u2715</button>
          </div>
          <div id="alert-modal-body" class="alert-modal-body" style="background:#0a0a0a;padding:0;"></div>
          <div class="alert-modal-footer">
            <button class="pixel-btn" id="alert-modal-ok">OK</button>
          </div>
        </div>`;
      document.body.appendChild(overlay);
      const close = () => {
        overlay.classList.add('hidden');
        if (this._alertXterm) { this._alertXterm.dispose(); this._alertXterm = null; }
      };
      overlay.querySelector('#alert-modal-close').addEventListener('click', close);
      overlay.querySelector('#alert-modal-ok').addEventListener('click', close);
      overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    }
    overlay.querySelector('#alert-modal-title').textContent = title;
    const body = overlay.querySelector('#alert-modal-body');
    body.innerHTML = '';
    if (this._alertXterm) { this._alertXterm.dispose(); this._alertXterm = null; }
    this._alertXterm = new XTermLog(body, { fontSize: 12 });
    for (const line of lines) {
      this._alertXterm.writeln(line);
    }
    overlay.classList.remove('hidden');
  }

  // ----------- Unified Conversation Methods -----------

  async _openConversation(convId) {
    const chatContainer = document.getElementById('right-panel-chat');

    // Hide CEO Console + CEO Inbox sections only, keep Activity Log visible
    for (const target of ['ceo-body']) {
      const body = document.getElementById(target);
      if (body) body.style.display = 'none';
      // Hide the corresponding collapsible header
      const header = body?.previousElementSibling;
      if (header?.classList.contains('collapsible-header')) header.style.display = 'none';
    }
    chatContainer.classList.remove('hidden');

    if (!this._chatPanel) {
      this._chatPanel = new ChatPanel(chatContainer);
    }
    // Always re-wire callbacks (may switch between 1-on-1 and inbox)
    this._chatPanel.onSend((id, text, attachments) => this._sendConversationMessage(id, text, attachments));
    this._chatPanel.onClear((id) => this._clearConversationHistory(id));
    this._chatPanel.onClose((id) => this._closeConversation(id));

    // Fetch conversation + messages
    let convResp, msgsResp;
    try {
      [convResp, msgsResp] = await Promise.all([
        fetch(`/api/conversation/${convId}`).then(r => r.json()),
        fetch(`/api/conversation/${convId}/messages`).then(r => r.json()),
      ]);
    } catch (err) {
      console.error('Failed to load conversation:', err);
      chatContainer.classList.add('hidden');
      this._restoreConsoleSections();
      return;
    }

    const empName = this._resolveEmployeeName(convResp.employee_id);
    this._chatPanel.setConversation(convId, convResp.type, empName);
    this._chatPanel.renderMessages(msgsResp.messages);
    this._chatPanel.setInputEnabled(convResp.phase === 'active');
  }

  _resolveEmployeeName(employeeId) {
    // Try to find from office renderer state, then company state snapshot
    const sources = [
      window.officeRenderer?.state?.employees,
      window.app?._lastSnapshot?.employees,
    ];
    for (const employees of sources) {
      if (!Array.isArray(employees)) continue;
      const emp = employees.find(e => e.id === employeeId);
      if (emp) return emp.name || emp.nickname || employeeId;
    }
    return employeeId;
  }

  _resolveEmployeeNickname(employeeId) {
    // Returns "花名 (编号)" format for compact display
    const sources = [
      window.officeRenderer?.state?.employees,
      window.app?._lastSnapshot?.employees,
    ];
    for (const employees of sources) {
      if (!employees) continue;
      const list = Array.isArray(employees) ? employees : Object.values(employees);
      const emp = list.find(e => e.id === employeeId || e.employee_id === employeeId);
      if (emp) {
        const nick = emp.nickname || emp.name || employeeId;
        return nick === employeeId ? employeeId : `${nick} (${employeeId})`;
      }
    }
    return employeeId;
  }

  async _startOneononeConversation(employeeId) {
    const resp = await fetch('/api/conversation/create', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        type: 'oneonone', employee_id: employeeId, tools_enabled: true,
      }),
    });
    const conv = await resp.json();
    // Open 1-on-1 in the xterm terminal instead of ChatPanel
    await this._openOneononeInTerminal(conv);
    await this._refreshOneononeList();
  }

  async _openProductPlanningConversation(slug, convId) {
    // Reuse the 1-on-1 terminal pattern for product planning conversations
    this._currentCeoProject = null;
    this._currentConvId = convId;
    this._currentConvType = 'product';
    this._currentConvEmployeeId = null;

    // Clear active states
    document.querySelectorAll('.ceo-proj-item').forEach(el => el.classList.remove('active'));
    document.querySelectorAll('.ceo-oneonone-item').forEach(el => el.classList.remove('active'));

    // Load existing messages
    let messages = [];
    try {
      const resp = await fetch(`/api/conversation/${encodeURIComponent(convId)}/messages`);
      const data = await resp.json();
      messages = data.messages || [];
    } catch (e) {
      console.error('[_openProductPlanningConversation]', e);
    }

    // Convert to terminal format
    const history = messages.map(m => ({
      role: m.sender === 'ceo' ? 'ceo' : 'system',
      text: m.text || '',
      source: m.sender === 'ceo' ? undefined : 'EA',
    }));

    this._ceoTerm?.showChat(`plan:${slug}`, history);
  }

  async _sendConversationMessage(convId, text, attachments) {
    if (!this._chatPanel) return;
    this._chatPanel.showTyping(true);
    try {
      const resp = await fetch(`/api/conversation/${convId}/message`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ text, attachments }),
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(`Server error (${resp.status})${errText ? `: ${errText}` : ''}`);
      }
    } catch (err) {
      this._chatPanel.showTyping(false);
      this._showToast(`Failed to send message: ${err.message}`, 'error');
    }
    // Reply arrives via WebSocket conversation_message event
  }

  async _clearConversationHistory(convId) {
    if (!this._chatPanel || !convId) return;
    if (this._chatPanel.getConvType() !== 'oneonone') return;

    const confirmed = confirm('要清空该员工的全部一对一记录吗？此操作不可恢复。');
    if (!confirmed) return;

    try {
      const resp = await fetch(`/api/conversation/${convId}/clear`, { method: 'POST' });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(data.detail || data.error || `Server error (${resp.status})`);
      }

      const msgsResp = await fetch(`/api/conversation/${convId}/messages`).then(r => r.json());
      this._chatPanel.renderMessages(msgsResp.messages || []);
      this._chatPanel.showTyping(false);

      const empName = this._resolveEmployeeName(data.employee_id || '');
      this.logEntry('系统', `🧹 Cleared 1-on-1 history for ${empName}.`, 'system');
    } catch (err) {
      this._showToast(`Failed to clear history: ${err.message}`, 'error');
    }
  }

  async _closeConversation(convId) {
    if (!this._chatPanel) return;
    const convType = this._chatPanel.getConvType();
    const waitHooks = convType === 'oneonone';

    // Show reflection status for 1-on-1
    if (waitHooks) {
      this._chatPanel.setInputEnabled(false);
      this.logEntry('系统', '正在结束一对一…员工在复盘对话…', 'system');
    }

    const resp = await fetch(`/api/conversation/${convId}/close?wait_hooks=${waitHooks}`, {
      method: 'POST',
    }).then(r => r.json()).catch(() => ({}));

    // Log 1-on-1 reflection results
    if (waitHooks && resp.hook_result) {
      const hr = resp.hook_result;
      const empName = this._resolveEmployeeName(resp.employee_id || '');
      if (hr.principles_updated) {
        this.logEntry('系统', `${empName} 已根据会议内容更新了工作准则。`, 'system');
      }
      if (hr.note_saved) {
        this.logEntry('系统', `一对一记录已存入 ${empName} 的指导档案。`, 'system');
      }
      if (!hr.principles_updated && !hr.note_saved) {
        this.logEntry('系统', `与 ${empName} 的一对一沟通已结束（本次未生成复盘）。`, 'system');
      }
    }

    // Restore CEO Console + CEO Inbox sections
    const chatContainer = document.getElementById('right-panel-chat');
    chatContainer.classList.add('hidden');
    this._restoreConsoleSections();
    this._chatPanel = null;
  }

  _restoreConsoleSections() {
    for (const target of ['ceo-body']) {
      const body = document.getElementById(target);
      if (body) body.style.display = '';
      const header = body?.previousElementSibling;
      if (header?.classList.contains('collapsible-header')) header.style.display = '';
    }
    // Hide EA auto-reply toggle when returning to inbox list
    const eaToggle = document.getElementById('ea-autoreply-toggle');
    if (eaToggle) eaToggle.classList.add('hidden');
  }


  _showProjectReportModal(data) {
    const empName = data.employee_name || data.employee_id || '';
    const autoConfirmSec = data.auto_confirm_seconds || 120;
    const projectId = data.project_id || '';
    const overlay = document.createElement('div');
    overlay.className = 'project-report-overlay';
    overlay.innerHTML = `
      <div class="project-report-dialog">
        <div class="project-report-header">📊 ${this._escHtml(data.subject || 'Project Report')}</div>
        <div class="project-report-body">${this._renderMarkdown(data.report || '')}</div>
        <div class="project-report-meta">
          <span>Employee: ${this._escHtml(empName)}</span>
          <span>${data.timestamp ? new Date(data.timestamp).toLocaleString() : ''}</span>
        </div>
        <div class="project-report-actions">
          <button class="pixel-btn project-report-confirm">✓ Confirm</button>
          <span class="project-report-countdown" style="color:var(--text-dim);font-size:5px;margin-left:6px;">Auto-confirm in ${autoConfirmSec}s</span>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    const confirmBtn = overlay.querySelector('.project-report-confirm');
    const countdownEl = overlay.querySelector('.project-report-countdown');
    confirmBtn.focus();

    let remaining = autoConfirmSec;
    const countdownInterval = setInterval(() => {
      remaining--;
      if (remaining <= 0) {
        clearInterval(countdownInterval);
        confirmAndDismiss();
        return;
      }
      countdownEl.textContent = `${remaining} 秒后自动确认`;
    }, 1000);

    const dismiss = () => {
      clearInterval(countdownInterval);
      overlay.remove();
      document.removeEventListener('keydown', onKey);
    };
    const confirmAndDismiss = () => {
      if (projectId) {
        fetch(`/api/ceo/report/${encodeURIComponent(projectId)}/confirm`, { method: 'POST' })
          .then(r => r.json())
          .then(d => { if (d.status === 'ok') console.log('[ceo_report] confirmed', projectId); })
          .catch(err => console.error('[ceo_report] confirm failed:', err));
      }
      dismiss();
    };
    const onKey = (e) => { if (e.key === 'Escape') dismiss(); };
    confirmBtn.addEventListener('click', confirmAndDismiss);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) dismiss(); });
    document.addEventListener('keydown', onKey);
  }

  _escapeHtml(text) {
    if (text == null) return '';
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  /**
   * Lightweight Markdown → HTML renderer.
   * Handles: headers, bold, italic, inline code, code blocks, lists, links, newlines.
   */
  /**
   * Initialize lazy file trees — click to load top-level, click dirs to expand.
   * Call after DOM insertion of elements with class="lazy-file-tree".
   */
  _initLazyFileTrees(container) {
    const trees = container.querySelectorAll('.lazy-file-tree');
    trees.forEach(tree => {
      if (tree.dataset.initialized) return;
      tree.dataset.initialized = '1';
      // Auto-load first level immediately — subdirectories are lazy
      this._loadLazyDir(tree, tree.dataset.projectId, '');
    });
  }

  async _loadLazyDir(container, projectId, dirPath) {
    container.innerHTML = '<div style="color:var(--text-dim);">加载中…</div>';
    try {
      // Encode each path segment individually to preserve '/' separators (e.g. slug/iter_001)
      const encodedId = projectId.split('/').map(encodeURIComponent).join('/');
      const url = `/api/projects/${encodedId}/ls?path=${encodeURIComponent(dirPath)}`;
      const resp = await fetch(url);
      if (!resp.ok) { container.innerHTML = '<div style="color:var(--pixel-red);">加载失败</div>'; return; }
      const data = await resp.json();
      const entries = data.entries || [];
      if (entries.length === 0) {
        container.innerHTML = '<div style="color:var(--text-dim);">空</div>';
        return;
      }
      let html = '';
      const esc = s => this._escHtml(s);
      const iconFor = ext => ({png:'\uD83D\uDDBC',jpg:'\uD83D\uDDBC',jpeg:'\uD83D\uDDBC',gif:'\uD83D\uDDBC',svg:'\uD83D\uDDBC',pdf:'\uD83D\uDCC3'})[ext] || '\uD83D\uDCC4';
      for (const entry of entries) {
        const childPath = dirPath ? `${dirPath}/${entry.name}` : entry.name;
        if (entry.type === 'dir') {
          html += `<div class="lazy-dir-entry" style="padding:2px 0;cursor:pointer;color:var(--pixel-yellow);" data-dir-path="${esc(childPath)}" data-project-id="${esc(projectId)}">`;
          html += `<span class="lazy-dir-arrow">\u25B6</span> ${esc(entry.name)}/`;
          html += `</div>`;
          html += `<div class="lazy-dir-children hidden" style="padding-left:12px;"></div>`;
        } else {
          const ext = entry.name.split('.').pop().toLowerCase();
          const encodedPid = projectId.split('/').map(encodeURIComponent).join('/');
          const fileUrl = `/api/projects/${encodedPid}/files/${encodeURIComponent(childPath)}`;
          html += `<div class="project-file-item" data-file="${esc(childPath)}" data-url="${esc(fileUrl)}" data-ext="${ext}" style="padding:2px 0;color:var(--pixel-green);cursor:pointer;">`;
          html += `${iconFor(ext)} ${esc(entry.name)}`;
          html += `</div>`;
        }
      }
      container.innerHTML = html;
      // Wire directory click handlers
      container.querySelectorAll('.lazy-dir-entry').forEach(dir => {
        dir.addEventListener('click', () => {
          const childrenEl = dir.nextElementSibling;
          if (childrenEl.dataset.loaded) {
            childrenEl.classList.toggle('hidden');
            dir.querySelector('.lazy-dir-arrow').textContent = childrenEl.classList.contains('hidden') ? '\u25B6' : '\u25BE';
          } else {
            childrenEl.dataset.loaded = '1';
            childrenEl.classList.remove('hidden');
            dir.querySelector('.lazy-dir-arrow').textContent = '\u25BE';
            this._loadLazyDir(childrenEl, dir.dataset.projectId, dir.dataset.dirPath);
          }
        });
      });
      // Wire file click handlers
      this._wireFileItemClicks(container, projectId);
    } catch (err) {
      container.innerHTML = `<div style="color:var(--pixel-red);">Error: ${this._escHtml(err.message)}</div>`;
    }
  }

  _wireFileItemClicks(container, projectId) {
    container.querySelectorAll('.project-file-item').forEach(item => {
      item.addEventListener('click', () => {
        this._openProjectFile(item.dataset.file, item.dataset.url, item.dataset.ext);
      });
    });
  }

  _renderMarkdown(md) {
    if (!md) return '';
    let html = this._escapeHtml(md);
    // Code blocks (```...```)
    html = html.replace(/```(\w*)\n([\s\S]*?)```/g, '<pre class="md-code-block"><code>$2</code></pre>');
    // Headers (# to ####)
    html = html.replace(/^####\s+(.+)$/gm, '<div class="md-h4">$1</div>');
    html = html.replace(/^###\s+(.+)$/gm, '<div class="md-h3">$1</div>');
    html = html.replace(/^##\s+(.+)$/gm, '<div class="md-h2">$1</div>');
    html = html.replace(/^#\s+(.+)$/gm, '<div class="md-h1">$1</div>');
    // Bold (**text**)
    html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    // Italic (*text*)
    html = html.replace(/\*(.+?)\*/g, '<em>$1</em>');
    // Inline code (`code`)
    html = html.replace(/`([^`]+)`/g, '<code class="md-inline-code">$1</code>');
    // Unordered lists (- item)
    html = html.replace(/^(\s*)[-*]\s+(.+)$/gm, '$1<div class="md-li">$2</div>');
    // Ordered lists (1. item)
    html = html.replace(/^\s*\d+\.\s+(.+)$/gm, '<div class="md-li md-oli">$1</div>');
    // Horizontal rule (--- or ***)
    html = html.replace(/^[-*]{3,}$/gm, '<hr class="md-hr">');
    // Line breaks
    html = html.replace(/\n/g, '<br>');
    // Clean up double <br> after block elements
    html = html.replace(/<\/div><br>/g, '</div>');
    html = html.replace(/<\/pre><br>/g, '</pre>');
    html = html.replace(/<hr class="md-hr"><br>/g, '<hr class="md-hr">');
    return html;
  }

  /** Returns true if the action is allowed (not in cooldown). Sets a 5s cooldown on first call. */
  _checkCooldown(actionKey, cooldownMs = 5000) {
    const now = Date.now();
    const last = this._actionCooldowns[actionKey] || 0;
    if (now - last < cooldownMs) {
      console.debug(`[cooldown] ${actionKey} blocked, ${cooldownMs - (now - last)}ms remaining`);
      return false;
    }
    this._actionCooldowns[actionKey] = now;
    return true;
  }

  async submitTask(mode = 'standard', taskText = null) {
    const task = taskText || '';
    if (!task) return;
    if (!this._checkCooldown('submitTask')) return;

    // Use currently selected project if any
    const projectId = this._currentCeoProject || '';

    // Build multipart FormData — task + files in one request
    const formData = new FormData();
    formData.append('task', task);
    if (projectId) formData.append('project_id', projectId);
    if (mode !== 'standard') formData.append('mode', mode);
    const productId = document.getElementById('ceo-product-select')?.value || '';
    if (productId) formData.append('product_id', productId);
    for (const f of this._taskPendingFiles) {
      formData.append('files', f.file);
    }
    this._taskPendingFiles = [];

    fetch('/api/ceo/task', {
      method: 'POST',
      body: formData,
    })
      .then(r => r.json())
      .then(data => {
        this.logEntry('CEO', `Task assigned to ${data.routed_to}`, 'ceo');
        // Refresh terminal sessions — new project should appear
        this._refreshCeoProjectList();
      })
      .catch(err => {
        this.logEntry('系统', `Submit failed: ${err.message}`, 'system');
      });
  }

  // ===== Product Selector =====
  _initProductSelector() {
    const sel = document.getElementById('ceo-product-select');
    if (!sel) return;
    sel.addEventListener('change', () => {
      if (sel.value) {
        sel.style.borderColor = 'var(--pixel-cyan)';
        sel.style.color = 'var(--pixel-white)';
      } else {
        sel.style.borderColor = '';
        sel.style.color = '';
      }
    });
  }

  async _refreshProductSelector() {
    try {
      const data = await fetch('/api/products').then(r => r.json());
      const sel = document.getElementById('ceo-product-select');
      if (!sel) return;
      const current = sel.value || '';
      sel.innerHTML = '<option value="">无产品</option>';
      for (const p of data) {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = p.name;
        sel.appendChild(opt);
      }
      sel.value = current;  // preserve selection
    } catch (e) {
      console.debug('[_refreshProductSelector] failed:', e);
    }
  }

  // ===== CEO Typing Indicator =====
  _showCeoTyping() {
    const el = document.getElementById('ceo-typing-indicator');
    if (el) el.classList.remove('hidden');
  }

  _hideCeoTyping() {
    const el = document.getElementById('ceo-typing-indicator');
    if (el) el.classList.add('hidden');
  }

  // ===== Create Product Modal =====
  _initCreateProductModal() {
    const btn = document.getElementById('create-product-btn');
    const modal = document.getElementById('create-product-modal');
    if (!btn || !modal) return;

    // Open modal
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      modal.classList.remove('hidden');
      this._populateProductOwnerDropdown();
      // Reset form
      document.getElementById('create-product-name').value = '';
      document.getElementById('create-product-desc').value = '';
      document.getElementById('kr-list').innerHTML = '';
    });

    // Close modal
    modal.querySelector('.modal-close')?.addEventListener('click', () => {
      modal.classList.add('hidden');
    });
    modal.addEventListener('click', (e) => {
      if (e.target === modal) modal.classList.add('hidden');
    });

    // Add KR button
    document.getElementById('add-kr-btn')?.addEventListener('click', () => {
      this._addKrRow();
    });

    // Submit
    document.getElementById('submit-create-product')?.addEventListener('click', () => {
      this._submitCreateProduct();
    });

    // Import product from JSON file
    document.getElementById('import-product-btn')?.addEventListener('click', () => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.json';
      input.addEventListener('change', async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        try {
          const text = await file.text();
          const bundle = JSON.parse(text);
          const ownerId = prompt('Enter owner employee ID (e.g. 00004):');
          if (!ownerId) return;
          bundle.owner_id = ownerId;
          bundle.auto_activate = true;
          const res = await fetch('/api/product/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(bundle),
          });
          const result = await res.json();
          if (result.status === 'imported') {
            this.updateProjectsPanel();
            this._refreshProductSelector();
            this._showToast(`Imported "${bundle.product.name}" — ${result.issues_created} issues, ${result.krs_created} KRs`, 'success', 5000);
          } else {
            this._showToast('Import failed: ' + (result.detail || 'Unknown error'), 'error');
          }
        } catch (err) {
          console.error('导入失败：', err);
          this._showToast('Import failed: ' + err.message, 'error');
        }
      });
      input.click();
    });
  }

  _addKrRow() {
    const list = document.getElementById('kr-list');
    if (!list) return;
    const row = document.createElement('div');
    row.className = 'kr-form-row';
    row.innerHTML = `
      <input type="text" class="kr-title-input form-input" placeholder="KR 标题" />
      <input type="number" class="kr-target-input form-input" placeholder="目标值" style="width:70px" />
      <input type="text" class="kr-unit-input form-input" placeholder="单位" style="width:60px" />
      <button class="kr-remove-btn" title="Remove">&times;</button>
    `;
    row.querySelector('.kr-remove-btn').addEventListener('click', () => row.remove());
    list.appendChild(row);
  }

  _populateProductOwnerDropdown() {
    const sel = document.getElementById('create-product-owner');
    if (!sel) return;
    sel.innerHTML = '<option value="">选择负责人…</option>';
    for (const emp of (this._cachedEmployees || [])) {
      const opt = document.createElement('option');
      opt.value = emp.id;
      opt.textContent = `${emp.name || emp.id} (${emp.role || ''})`;
      sel.appendChild(opt);
    }
  }

  async _submitCreateProduct() {
    const name = document.getElementById('create-product-name')?.value?.trim();
    const desc = document.getElementById('create-product-desc')?.value?.trim();
    const ownerId = document.getElementById('create-product-owner')?.value || '';

    if (!name) {
      this._showToast('Product name is required', 'warning');
      return;
    }

    // Collect KRs
    const krRows = document.querySelectorAll('#kr-list .kr-form-row');
    const krs = [];
    for (const row of krRows) {
      const title = row.querySelector('.kr-title-input')?.value?.trim();
      const target = parseFloat(row.querySelector('.kr-target-input')?.value) || 0;
      const unit = row.querySelector('.kr-unit-input')?.value?.trim() || '';
      if (title && target > 0) {
        krs.push({ title, target, unit });
      }
    }

    try {
      // Create product
      const res = await fetch('/api/product', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, description: desc, owner_id: ownerId }),
      });
      const product = await res.json();
      const slug = product.slug;

      // Add KRs
      for (const kr of krs) {
        await fetch(`/api/product/${slug}/kr`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(kr),
        });
      }

      // Close modal and refresh
      document.getElementById('create-product-modal')?.classList.add('hidden');
      this.updateProjectsPanel();
      this._refreshProductSelector();
    } catch (e) {
      console.error('Failed to create product:', e);
      this._showToast('Failed to create product', 'error');
    }
  }

  // ===== Projects Panel =====
  _projectsPanelTimer = null;

  updateProjectsPanel() {
    // Debounce: rapid dirty ticks should not cause DOM thrashing
    clearTimeout(this._projectsPanelTimer);
    this._projectsPanelTimer = setTimeout(() => this._doUpdateProjectsPanel(), 300);
  }

  _renderProjectCard(p) {
    const card = document.createElement('div');
    const iterStatus = p.latest_iter_status || '';
    let statusClass = 'running';
    if (iterStatus === 'completed') {
      statusClass = 'completed';
    } else if (iterStatus === 'pending_confirmation' || iterStatus === 'pending' || iterStatus === 'holding') {
      statusClass = 'pending';
    } else if (p.status === 'archived') {
      statusClass = 'completed';
    }
    card.className = `project-panel-card status-${statusClass}`;
    card.dataset.projectId = p.project_id;
    const displayName = p.name || p.task || p.project_id;
    const meta = p.iteration_count != null
      ? `${p.iteration_count} iteration${p.iteration_count !== 1 ? 's' : ''} · ${p.status}`
      : p.status;
    card.innerHTML = `
      <div class="project-panel-name">${this._escHtml(displayName)}</div>
      <div class="project-panel-meta">${meta}</div>
      <button class="proj-card-del" title="删除这个项目（不影响磁盘上的原始代码目录）" aria-label="删除项目">删</button>
    `;
    card.style.cursor = 'pointer';
    card.addEventListener('click', () => {
      this._openProjectDetail(p.project_id);
      this._selectCeoProject(p.project_id);
      // 点项目=看这个项目的代码：右侧工作区如果收起来了就顺手展开
      this._ensureWorkspaceOpen();
    });
    const delBtn = card.querySelector('.proj-card-del');
    delBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      this._deleteProject(p.project_id, displayName);
    });
    return card;
  }

  // ===== Toast Notifications =====

  _showToast(message, type = 'info', duration = 3000) {
    let container = document.querySelector('.app-toast-container');
    if (!container) {
      container = document.createElement('div');
      container.className = 'app-toast-container';
      document.body.appendChild(container);
    }
    const toast = document.createElement('div');
    toast.className = `app-toast toast-${type}`;
    toast.textContent = message;
    toast.addEventListener('click', () => {
      toast.classList.add('toast-out');
      setTimeout(() => toast.remove(), 200);
    });
    container.appendChild(toast);
    setTimeout(() => {
      if (toast.parentNode) {
        toast.classList.add('toast-out');
        setTimeout(() => toast.remove(), 200);
      }
    }, duration);
  }

  // ===== Product Detail Modal =====

  _openProductDetail(slug) {
    fetch(`/api/product/${encodeURIComponent(slug)}/detail`)
      .then(r => r.json())
      .then(data => {
        if (!data.product) return;
        const modal = document.getElementById('product-modal');
        const content = document.getElementById('product-detail-content');
        modal.classList.remove('hidden');
        this._renderProductDetail(data, content);
      })
      .catch(err => console.error('[_openProductDetail]', err));
  }

  _renderProductDetail(data, container) {
    const { product, issues, versions, projects } = data;

    container.innerHTML = '';

    // Tab bar
    const tabs = document.createElement('div');
    tabs.className = 'project-tabs';
    const tabDefs = [
      { id: 'overview', label: 'Overview' },
      { id: 'issues', label: `任务项（${issues.length}）` },
      { id: 'kanban', label: 'Kanban' },
      { id: 'roadmap', label: 'Roadmap' },
      { id: 'reviews', label: `评审（${(data.reviews || []).length}）` },
      { id: 'activity', label: 'Activity' },
      { id: 'projects', label: `项目（${projects.length}）` },
    ];
    const tabContent = document.createElement('div');
    tabContent.className = 'product-tab-content';

    for (const t of tabDefs) {
      const btn = document.createElement('button');
      btn.className = `project-tab${t.id === 'overview' ? ' active' : ''}`;
      btn.textContent = t.label;
      btn.addEventListener('click', () => {
        tabs.querySelectorAll('.project-tab').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this._renderProductTab(t.id, data, tabContent);
      });
      tabs.appendChild(btn);
    }

    container.appendChild(tabs);
    container.appendChild(tabContent);
    this._renderProductTab('overview', data, tabContent);
  }

  _renderProductTab(tabId, data, container) {
    const { product, issues, versions, projects } = data;
    const slug = product.slug;
    container.innerHTML = '';

    if (tabId === 'overview') {
      this._renderProductOverview(product, versions, slug, container);
    } else if (tabId === 'issues') {
      this._renderProductIssues(issues, slug, container, data);
    } else if (tabId === 'kanban') {
      this._renderProductKanban(slug, container, data);
    } else if (tabId === 'roadmap') {
      this._renderProductRoadmap(slug, container);
    } else if (tabId === 'reviews') {
      this._renderProductReviews(data.reviews || [], slug, container);
    } else if (tabId === 'activity') {
      this._renderProductActivity(slug, container);
    } else if (tabId === 'projects') {
      this._renderProductProjects(projects, container);
    }
  }

  _renderProductOverview(product, versions, slug, container) {
    // Header: name + version + status
    const header = document.createElement('div');
    header.className = 'product-detail-header';

    const nameEl = document.createElement('h2');
    nameEl.className = 'product-detail-name';
    nameEl.textContent = product.name;
    this._makeEditable(nameEl, 'name', slug);
    header.appendChild(nameEl);

    const meta = document.createElement('div');
    meta.className = 'product-detail-meta';
    meta.innerHTML = `v${this._escHtml(product.current_version || '0.1.0')} \u00B7 `;
    const statusSel = document.createElement('select');
    statusSel.className = 'form-input';
    statusSel.style.width = 'auto';
    statusSel.style.marginLeft = '8px';
    statusSel.innerHTML = '<option value="planning">规划中</option><option value="active">进行中</option><option value="archived">已归档</option>';
    statusSel.value = product.status || 'active';
    statusSel.addEventListener('change', () => {
      fetch(`/api/product/${encodeURIComponent(slug)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: statusSel.value }),
      }).then(() => this._openProductDetail(slug));
    });
    meta.appendChild(statusSel);
    header.appendChild(meta);

    // Planning/Activate/Archive buttons based on status
    if (product.status === 'planning') {
      const planBtn = document.createElement('button');
      planBtn.className = 'btn-primary';
      planBtn.style.width = 'auto';
      planBtn.style.marginLeft = '8px';
      planBtn.textContent = '开始规划';
      planBtn.addEventListener('click', async () => {
        const res = await fetch(`/api/product/${encodeURIComponent(slug)}/planning`, { method: 'POST' });
        const data = await res.json();
        if (data.conversation_id) {
          // Close product modal and open planning conversation
          document.getElementById('product-modal')?.classList.add('hidden');
          this._openProductPlanningConversation(slug, data.conversation_id);
        }
      });
      header.appendChild(planBtn);

      const activateBtn = document.createElement('button');
      activateBtn.className = 'btn-small';
      activateBtn.style.marginLeft = '4px';
      activateBtn.textContent = '启用产品';
      activateBtn.addEventListener('click', async () => {
        await fetch(`/api/product/${encodeURIComponent(slug)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'active' }),
        });
        this._openProductDetail(slug);
        this.updateProjectsPanel();
      });
      header.appendChild(activateBtn);
    }

    // Export button (always visible)
    const exportBtn = document.createElement('button');
    exportBtn.className = 'btn-small';
    exportBtn.style.marginLeft = '4px';
    exportBtn.textContent = '导出';
    exportBtn.addEventListener('click', async () => {
      const res = await fetch(`/api/product/${encodeURIComponent(slug)}/export`);
      const data = await res.json();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${slug}-export.json`;
      a.click();
      URL.revokeObjectURL(url);
    });
    header.appendChild(exportBtn);

    // Delete button
    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'btn-small btn-danger';
    deleteBtn.style.marginLeft = '4px';
    deleteBtn.textContent = '删除';
    deleteBtn.addEventListener('click', async () => {
      if (!confirm(`要删除产品「${product.name}」及其全部数据吗？此操作不可恢复。`)) return;
      try {
        const res = await fetch(`/api/product/${encodeURIComponent(slug)}`, { method: 'DELETE' });
        if (!res.ok) throw new Error(`Server error: ${res.status}`);
        document.getElementById('product-modal').classList.add('hidden');
        this.updateProjectsPanel();
        this._refreshProductSelector();
      } catch (err) {
        console.error('Delete failed:', err);
        this._showToast('Delete failed: ' + err.message, 'error');
      }
    });
    header.appendChild(deleteBtn);

    container.appendChild(header);

    // Objective
    const objLabel = document.createElement('div');
    objLabel.className = 'product-section-label';
    objLabel.textContent = '目标（Objective）';
    container.appendChild(objLabel);
    const objEl = document.createElement('div');
    objEl.className = 'product-detail-objective';
    objEl.textContent = product.description || product.objective || '(no objective set)';
    this._makeEditable(objEl, 'description', slug);
    container.appendChild(objEl);

    // Owner
    const ownerLabel = document.createElement('div');
    ownerLabel.className = 'product-section-label';
    ownerLabel.textContent = '负责人';
    container.appendChild(ownerLabel);
    const ownerEl = document.createElement('select');
    ownerEl.className = 'form-input';
    ownerEl.style.width = 'auto';
    ownerEl.innerHTML = '<option value="">未分配</option>';
    for (const emp of (this._cachedEmployees || [])) {
      const opt = document.createElement('option');
      opt.value = emp.id;
      opt.textContent = `${emp.name || emp.id}`;
      ownerEl.appendChild(opt);
    }
    ownerEl.value = product.owner_id || '';
    ownerEl.addEventListener('change', () => {
      fetch(`/api/product/${encodeURIComponent(slug)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ owner_id: ownerEl.value }),
      });
    });
    container.appendChild(ownerEl);

    // KR Section
    const krLabel = document.createElement('div');
    krLabel.className = 'product-section-label';
    krLabel.textContent = '关键结果（Key Results）';
    container.appendChild(krLabel);

    const krList = document.createElement('div');
    krList.className = 'product-kr-list';
    for (const kr of (product.key_results || [])) {
      const krRow = document.createElement('div');
      krRow.className = 'product-kr-detail-row';
      const target = kr.target || 0;
      const current = kr.current || 0;
      const pct = target > 0 ? Math.min(100, (current / target) * 100) : 0;
      const unit = kr.unit ? ` ${this._escHtml(kr.unit)}` : '';

      // Editable title
      const titleEl = document.createElement('span');
      titleEl.className = 'kr-detail-title';
      titleEl.textContent = kr.title;
      this._makeKrFieldEditable(titleEl, slug, kr.id, 'title');

      // Editable current value
      const currentEl = document.createElement('span');
      currentEl.className = 'kr-detail-current';
      currentEl.textContent = String(current);
      this._makeKrCurrentEditable(currentEl, slug, kr.id);

      // Progress bar
      const progTrack = document.createElement('div');
      progTrack.className = 'kr-progress-track kr-detail-track';
      progTrack.innerHTML = `<div class="kr-progress-bar" style="width:${pct}%"></div>`;

      const targetEl = document.createElement('span');
      targetEl.className = 'kr-detail-target';
      targetEl.textContent = String(target);
      this._makeKrNumericEditable(targetEl, slug, kr.id, 'target');

      const unitEl = document.createElement('span');
      unitEl.className = 'kr-detail-unit';
      unitEl.textContent = unit;
      this._makeKrFieldEditable(unitEl, slug, kr.id, 'unit');

      // Delete KR button
      const delKrBtn = document.createElement('button');
      delKrBtn.className = 'kr-remove-btn';
      delKrBtn.innerHTML = '&times;';
      delKrBtn.title = '删除关键结果';
      delKrBtn.addEventListener('click', async () => {
        if (!confirm(`Delete KR "${kr.title}"?`)) return;
        try {
          const r = await fetch(`/api/product/${encodeURIComponent(slug)}/kr/${encodeURIComponent(kr.id)}`, { method: 'DELETE' });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          this._showToast('KR deleted', 'success');
          this._openProductDetail(slug);
        } catch (err) { this._showToast(`Failed: ${err.message}`, 'error'); }
      });

      krRow.appendChild(titleEl);
      krRow.appendChild(document.createTextNode(': '));
      krRow.appendChild(currentEl);
      krRow.appendChild(document.createTextNode('/'));
      krRow.appendChild(targetEl);
      krRow.appendChild(unitEl);
      krRow.appendChild(document.createTextNode(` (${pct.toFixed(0)}%)`));
      krRow.appendChild(progTrack);
      krRow.appendChild(delKrBtn);
      krList.appendChild(krRow);
    }

    // Add KR button
    const addKrBtn = document.createElement('button');
    addKrBtn.className = 'btn-small';
    addKrBtn.textContent = '+ 添加 KR';
    addKrBtn.addEventListener('click', () => this._showAddKrInline(krList, slug));
    krList.appendChild(addKrBtn);
    container.appendChild(krList);

    // Version History
    const verLabel = document.createElement('div');
    verLabel.className = 'product-section-label';
    verLabel.textContent = '版本历史';
    container.appendChild(verLabel);

    if (versions.length > 0) {
      const verList = document.createElement('div');
      verList.className = 'product-version-list';
      for (const v of versions) {
        const verEl = document.createElement('div');
        verEl.className = 'product-version-item';
        const date = v.released_at ? new Date(v.released_at).toLocaleDateString() : '';
        const resolvedCount = (v.resolved_issue_ids || []).length;
        verEl.innerHTML = `<span class="ver-tag">v${this._escHtml(v.version)}</span> <span class="ver-date">${date}</span> <span class="ver-issues">${resolvedCount} issue${resolvedCount !== 1 ? 's' : ''} resolved</span>`;
        if (v.changelog) {
          const cl = document.createElement('div');
          cl.className = 'ver-changelog';
          cl.textContent = v.changelog;
          verEl.appendChild(cl);
        }
        verList.appendChild(verEl);
      }
      container.appendChild(verList);
    }

    // Release Version button
    const releaseBtn = document.createElement('button');
    releaseBtn.className = 'btn-small';
    releaseBtn.textContent = '+ 发布版本';
    releaseBtn.addEventListener('click', () => this._showReleaseVersionForm(container, slug));
    container.appendChild(releaseBtn);
  }

  _makeEditable(el, fieldName, slug) {
    el.style.cursor = 'pointer';
    el.title = '点击编辑';
    el.addEventListener('click', () => {
      if (el.querySelector('input, textarea')) return;
      const current = el.textContent;
      const isLong = current.length > 50;
      const input = document.createElement(isLong ? 'textarea' : 'input');
      input.className = 'inline-edit-input';
      input.value = current;
      if (isLong) input.rows = 3;
      el.textContent = '';
      el.appendChild(input);
      input.focus();

      const save = () => {
        const val = input.value.trim();
        el.textContent = val || current;
        if (val && val !== current) {
          fetch(`/api/product/${encodeURIComponent(slug)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ [fieldName]: val }),
          }).then(r => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
          }).catch(err => {
            console.error('Save failed:', err);
            el.textContent = current;
          });
        }
      };
      input.addEventListener('blur', save);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !isLong) { e.preventDefault(); save(); }
        if (e.key === 'Escape') { el.textContent = current; }
      });
    });
  }

  _makeKrCurrentEditable(el, slug, krId) {
    el.style.cursor = 'pointer';
    el.title = '点一下可编辑当前值';
    el.addEventListener('click', () => {
      if (el.querySelector('input')) return;
      const current = el.textContent;
      const input = document.createElement('input');
      input.type = 'number';
      input.className = 'inline-edit-input inline-edit-small';
      input.value = current;
      input.style.width = '60px';
      el.textContent = '';
      el.appendChild(input);
      input.focus();
      const save = () => {
        const val = parseFloat(input.value);
        el.textContent = isNaN(val) ? current : String(val);
        if (!isNaN(val) && String(val) !== current) {
          fetch(`/api/product/${encodeURIComponent(slug)}/kr/${encodeURIComponent(krId)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ current: val }),
          }).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); }).catch(err => { console.error('关键结果保存失败：', err); el.textContent = current; });
        }
      };
      input.addEventListener('blur', save);
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } if (e.key === 'Escape') el.textContent = current; });
    });
  }

  _makeKrNumericEditable(el, slug, krId, field) {
    el.style.cursor = 'pointer';
    el.title = '点击编辑';
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      if (el.querySelector('input')) return;
      const current = el.textContent;
      const input = document.createElement('input');
      input.type = 'number';
      input.className = 'inline-edit-input inline-edit-small';
      input.value = current;
      input.style.width = '60px';
      el.textContent = '';
      el.appendChild(input);
      input.focus();
      const save = () => {
        const val = parseFloat(input.value);
        el.textContent = isNaN(val) ? current : String(val);
        if (!isNaN(val) && String(val) !== current) {
          fetch(`/api/product/${encodeURIComponent(slug)}/kr/${encodeURIComponent(krId)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ [field]: val }),
          }).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); }).catch(err => { console.error('关键结果保存失败：', err); el.textContent = current; });
        }
      };
      input.addEventListener('blur', save);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); save(); }
        if (e.key === 'Escape') el.textContent = current;
      });
    });
  }

  _makeKrFieldEditable(el, slug, krId, field) {
    el.style.cursor = 'pointer';
    el.title = '点击编辑';
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      if (el.querySelector('input')) return;
      const current = el.textContent;
      const input = document.createElement('input');
      input.className = 'inline-edit-input';
      input.value = current;
      el.textContent = '';
      el.appendChild(input);
      input.focus();
      const save = () => {
        const val = input.value.trim();
        el.textContent = val || current;
        if (val && val !== current) {
          fetch(`/api/product/${encodeURIComponent(slug)}/kr/${encodeURIComponent(krId)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ [field]: val }),
          }).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); }).catch(err => { console.error('KR field save failed:', err); el.textContent = current; });
        }
      };
      input.addEventListener('blur', save);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); save(); }
        if (e.key === 'Escape') el.textContent = current;
      });
    });
  }

  _showAddKrInline(container, slug) {
    if (container.querySelector('.kr-inline-add')) return;
    const row = document.createElement('div');
    row.className = 'kr-inline-add kr-form-row';
    row.innerHTML = `
      <input type="text" class="kr-title-input form-input" placeholder="KR 标题" />
      <input type="number" class="kr-target-input form-input" placeholder="目标值" style="width:70px" />
      <input type="text" class="kr-unit-input form-input" placeholder="单位" style="width:60px" />
      <button class="btn-small kr-save-btn">Save</button>
      <button class="kr-remove-btn">&times;</button>
    `;
    row.querySelector('.kr-remove-btn').addEventListener('click', () => row.remove());
    row.querySelector('.kr-save-btn').addEventListener('click', async () => {
      const title = row.querySelector('.kr-title-input').value.trim();
      const target = parseFloat(row.querySelector('.kr-target-input').value);
      const unit = row.querySelector('.kr-unit-input').value.trim();
      if (!title || isNaN(target) || target <= 0) return;
      try {
        await fetch(`/api/product/${encodeURIComponent(slug)}/kr`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title, target, unit }),
        });
        row.remove();
        this._openProductDetail(slug);
      } catch (e) { console.error('Add KR failed:', e); }
    });
    const addBtn = container.querySelector('.btn-small');
    container.insertBefore(row, addBtn);
    row.querySelector('.kr-title-input').focus();
  }

  _renderProductIssues(issues, slug, container, fullData) {
    const toolbar = document.createElement('div');
    toolbar.className = 'product-issues-toolbar';
    const newBtn = document.createElement('button');
    newBtn.className = 'btn-small';
    newBtn.textContent = '+ 新建任务项';
    toolbar.appendChild(newBtn);

    // Status filter
    const statusSel = document.createElement('select');
    statusSel.className = 'form-input';
    statusSel.style.width = 'auto';
    statusSel.innerHTML = '<option value="">全部</option><option value="backlog">待办池</option><option value="planned">已计划</option><option value="in_progress">进行中</option><option value="in_review">评审中</option><option value="done">已完成</option><option value="released">已发布</option>';
    statusSel.addEventListener('change', () => renderFiltered());
    toolbar.appendChild(statusSel);

    // Priority filter
    const priSel = document.createElement('select');
    priSel.className = 'form-input';
    priSel.style.width = 'auto';
    priSel.innerHTML = '<option value="">全部优先级</option><option value="P0">P0</option><option value="P1">P1</option><option value="P2">P2</option><option value="P3">P3</option>';
    priSel.addEventListener('change', () => renderFiltered());
    toolbar.appendChild(priSel);

    // Text search
    const searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.className = 'issue-search-input';
    searchInput.placeholder = '搜索…';
    searchInput.addEventListener('input', () => renderFiltered());
    toolbar.appendChild(searchInput);

    container.appendChild(toolbar);

    const issueList = document.createElement('div');
    issueList.className = 'product-issues-list';
    container.appendChild(issueList);

    newBtn.addEventListener('click', () => this._showNewIssueInline(issueList, slug, fullData));

    const renderFiltered = () => {
      const sf = statusSel.value;
      const pf = priSel.value;
      const q = (searchInput.value || '').toLowerCase().trim();
      let filtered = issues;
      if (sf) filtered = filtered.filter(i => i.status === sf);
      if (pf) filtered = filtered.filter(i => i.priority === pf);
      if (q) filtered = filtered.filter(i =>
        (i.title || '').toLowerCase().includes(q) ||
        (i.description || '').toLowerCase().includes(q) ||
        (i.labels || []).some(l => l.toLowerCase().includes(q))
      );
      filtered.sort((a, b) => {
        const aDone = a.status === 'done' || a.status === 'released';
        const bDone = b.status === 'done' || b.status === 'released';
        if (aDone && !bDone) return 1;
        if (!aDone && bDone) return -1;
        return (a.priority || 'P3').localeCompare(b.priority || 'P3');
      });
      issueList.innerHTML = '';
      if (filtered.length === 0) {
        issueList.innerHTML = '<div class="task-empty">暂无任务项</div>';
        return;
      }
      for (const issue of filtered) {
        issueList.appendChild(this._renderIssueCard(issue, slug, fullData));
      }
    };
    renderFiltered();
  }

  _renderIssueCard(issue, slug, fullData) {
    const card = document.createElement('div');
    const priClass = (issue.priority || 'P2').toLowerCase();
    const isClosed = issue.status === 'done' || issue.status === 'released';
    card.className = `product-issue-card priority-${priClass}${isClosed ? ' issue-closed' : ''}`;

    // Header row
    const header = document.createElement('div');
    header.className = 'issue-card-header';

    const priEl = document.createElement('select');
    priEl.className = 'form-input issue-priority-select';
    priEl.style.width = 'auto';
    priEl.innerHTML = '<option value="P0">P0</option><option value="P1">P1</option><option value="P2">P2</option><option value="P3">P3</option>';
    priEl.value = issue.priority || 'P2';
    priEl.addEventListener('click', (e) => e.stopPropagation());
    priEl.addEventListener('change', () => {
      fetch(`/api/product/${encodeURIComponent(slug)}/issue/${encodeURIComponent(issue.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ priority: priEl.value }),
      }).then(() => this._openProductDetail(slug));
    });
    header.appendChild(priEl);

    const titleEl = document.createElement('span');
    titleEl.className = 'issue-card-title';
    titleEl.textContent = issue.title;
    this._makeIssueFieldEditable(titleEl, slug, issue.id, 'title', fullData);
    header.appendChild(titleEl);

    const statusEl = document.createElement('span');
    statusEl.className = `issue-card-status status-${issue.status}`;
    statusEl.textContent = issue.status;
    header.appendChild(statusEl);

    if (issue.story_points) {
      const spEl = document.createElement('span');
      spEl.className = 'issue-story-points';
      spEl.textContent = `${issue.story_points} 点`;
      header.appendChild(spEl);
    }

    // Action button (close/reopen)
    const actionBtn = document.createElement('button');
    actionBtn.className = 'issue-action-btn';
    if (isClosed) {
      actionBtn.textContent = '重新打开';
      actionBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await fetch(`/api/product/${encodeURIComponent(slug)}/issue/${encodeURIComponent(issue.id)}/reopen`, { method: 'POST' });
        this._openProductDetail(slug);
      });
    } else {
      actionBtn.textContent = '关闭';
      actionBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await fetch(`/api/product/${encodeURIComponent(slug)}/issue/${encodeURIComponent(issue.id)}/close`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ resolution: 'fixed' }),
        });
        this._openProductDetail(slug);
      });
    }
    header.appendChild(actionBtn);

    card.appendChild(header);

    // Expandable body
    const body = document.createElement('div');
    body.className = 'issue-card-body hidden';

    const descEl = document.createElement('div');
    descEl.className = 'issue-card-desc';
    descEl.textContent = issue.description || '(no description)';
    this._makeIssueFieldEditable(descEl, slug, issue.id, 'description', fullData);
    body.appendChild(descEl);

    const metaEl = document.createElement('div');
    metaEl.className = 'issue-card-meta';
    const labels = (issue.labels || []).map(l => `<span class="issue-label">${this._escHtml(l)}</span>`).join('');
    metaEl.innerHTML = `
      ${labels ? `<div>Labels: ${labels}</div>` : ''}
      ${issue.created_by ? `<div>创建人：${this._escHtml(issue.created_by)}</div>` : ''}
      ${issue.resolution ? `<div>Resolution: ${this._escHtml(issue.resolution)}</div>` : ''}
    `;
    body.appendChild(metaEl);

    // Sprint picker (dropdown)
    const sprintRow = document.createElement('div');
    sprintRow.textContent = '迭代：';
    const sprintSel = document.createElement('select');
    sprintSel.className = 'form-input';
    sprintSel.style.width = 'auto';
    sprintSel.style.display = 'inline';
    sprintSel.innerHTML = '<option value="">不属于任何迭代</option>';
    fetch(`/api/product/${encodeURIComponent(slug)}/sprints`)
      .then(r => r.json())
      .then(sprints => {
        for (const s of sprints.filter(s => s.status !== 'closed')) {
          const opt = document.createElement('option');
          opt.value = s.id;
          opt.textContent = `${s.name}${s.status === 'active' ? '（进行中）' : ''}`;
          sprintSel.appendChild(opt);
        }
        sprintSel.value = issue.sprint || '';
      })
      .catch(err => console.warn('加载冲刺失败：', err));
    sprintSel.addEventListener('change', () => {
      fetch(`/api/product/${encodeURIComponent(slug)}/issue/${encodeURIComponent(issue.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sprint: sprintSel.value || '' }),
      }).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); })
        .catch(err => this._showToast(`Failed: ${err.message}`, 'error'));
    });
    sprintRow.appendChild(sprintSel);
    body.appendChild(sprintRow);

    const assignRow = document.createElement('div');
    assignRow.textContent = '负责人：';
    const assignSel = document.createElement('select');
    assignSel.className = 'form-input';
    assignSel.style.width = 'auto';
    assignSel.style.display = 'inline';
    assignSel.innerHTML = '<option value="">未分配</option>';
    for (const emp of (this._cachedEmployees || [])) {
      const opt = document.createElement('option');
      opt.value = emp.id;
      opt.textContent = emp.name || emp.id;
      assignSel.appendChild(opt);
    }
    assignSel.value = issue.assignee_id || '';
    assignSel.addEventListener('click', (e) => e.stopPropagation());
    assignSel.addEventListener('change', () => {
      fetch(`/api/product/${encodeURIComponent(slug)}/issue/${encodeURIComponent(issue.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assignee_id: assignSel.value }),
      });
    });
    assignRow.appendChild(assignSel);
    body.appendChild(assignRow);

    const history = issue.history || [];
    if (history.length > 0) {
      const histEl = document.createElement('div');
      histEl.className = 'issue-card-history';
      histEl.innerHTML = '<div class="issue-history-label">变更历史</div>';
      const recent = history.slice(-5).reverse();
      for (const h of recent) {
        const hEntry = document.createElement('div');
        hEntry.className = 'issue-history-entry';
        const date = new Date(h.timestamp).toLocaleString();
        hEntry.textContent = `${date}：${h.field} ${h.old_value || '（无）'} \u2192 ${h.new_value}（${h.changed_by || '系统'}）`;
        histEl.appendChild(hEntry);
      }
      body.appendChild(histEl);
    }

    // Issue Links section
    this._renderIssueLinks(body, slug, issue, fullData);

    // Delete button
    const deleteRow = document.createElement('div');
    deleteRow.style.marginTop = '8px';
    deleteRow.style.paddingTop = '6px';
    deleteRow.style.borderTop = '1px solid rgba(255,255,255,0.05)';
    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'issue-delete-btn';
    deleteBtn.textContent = '删除任务项';
    deleteBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete issue "${issue.title}"?`)) return;
      try {
        const r = await fetch(`/api/product/${encodeURIComponent(slug)}/issue/${encodeURIComponent(issue.id)}`, { method: 'DELETE' });
        if (!r.ok) { const err = await r.json(); throw new Error(err.detail || r.statusText); }
        this._showToast('Issue deleted', 'success');
        this._openProductDetail(slug);
      } catch (err) { this._showToast(`Delete failed: ${err.message}`, 'error'); }
    });
    deleteRow.appendChild(deleteBtn);
    body.appendChild(deleteRow);

    card.appendChild(body);

    header.addEventListener('click', () => {
      body.classList.toggle('hidden');
    });

    return card;
  }

  _renderIssueLinks(container, slug, issue, fullData) {
    const section = document.createElement('div');
    section.className = 'issue-links-section';

    const hdr = document.createElement('div');
    hdr.className = 'issue-links-header';
    const title = document.createElement('span');
    title.className = 'issue-links-title';
    title.textContent = 'Links';
    hdr.appendChild(title);

    const addBtn = document.createElement('button');
    addBtn.className = 'btn-small';
    addBtn.textContent = '+';
    addBtn.style.padding = '0 4px';
    addBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this._showAddLinkForm(section, slug, issue, fullData);
    });
    hdr.appendChild(addBtn);
    section.appendChild(hdr);

    const list = document.createElement('div');
    list.className = 'issue-links-list';

    const links = issue.issue_links || [];
    if (links.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'task-empty';
      empty.style.fontSize = 'calc(5px + var(--font-boost))';
      empty.textContent = '暂无关联';
      list.appendChild(empty);
    } else {
      for (const link of links) {
        const row = document.createElement('div');
        row.className = 'issue-link-row';

        const typeEl = document.createElement('span');
        typeEl.className = 'issue-link-type';
        typeEl.textContent = link.relation;
        row.appendChild(typeEl);

        const targetEl = document.createElement('span');
        targetEl.className = 'issue-link-target';
        const targetIssue = (fullData.issues || []).find(i => i.id === link.issue_id);
        targetEl.textContent = targetIssue ? targetIssue.title : link.issue_id;
        row.appendChild(targetEl);

        const removeBtn = document.createElement('button');
        removeBtn.className = 'issue-link-remove';
        removeBtn.textContent = '\u00d7';
        removeBtn.title = '移除关联';
        removeBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          try {
            const r = await fetch(`/api/product/${encodeURIComponent(slug)}/issue/${encodeURIComponent(issue.id)}/link/${encodeURIComponent(link.issue_id)}`, { method: 'DELETE' });
            if (!r.ok) { const err = await r.json(); throw new Error(err.detail || r.statusText); }
            this._showToast('Link removed', 'success');
            this._openProductDetail(slug);
          } catch (err) { this._showToast(`解除关联失败：${err.message}`, 'error'); }
        });
        row.appendChild(removeBtn);
        list.appendChild(row);
      }
    }

    section.appendChild(list);
    container.appendChild(section);
  }

  _showAddLinkForm(container, slug, issue, fullData) {
    if (container.querySelector('.issue-link-add-row')) return;
    const row = document.createElement('div');
    row.className = 'issue-link-add-row';

    const relSel = document.createElement('select');
    relSel.className = 'form-input';
    relSel.style.width = 'auto';
    relSel.innerHTML = '<option value="blocks">blocks</option><option value="blocked_by">blocked_by</option><option value="relates_to">relates_to</option>';
    row.appendChild(relSel);

    const targetSel = document.createElement('select');
    targetSel.className = 'form-input';
    targetSel.style.width = 'auto';
    targetSel.innerHTML = '<option value="">选择任务项…</option>';
    for (const i of (fullData.issues || [])) {
      if (i.id === issue.id) continue;
      const opt = document.createElement('option');
      opt.value = i.id;
      opt.textContent = `[${i.priority || 'P2'}] ${i.title}`;
      targetSel.appendChild(opt);
    }
    row.appendChild(targetSel);

    const saveBtn = document.createElement('button');
    saveBtn.className = 'btn-small';
    saveBtn.textContent = '添加';
    saveBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!targetSel.value) return;
      try {
        const r = await fetch(`/api/product/${encodeURIComponent(slug)}/issue/${encodeURIComponent(issue.id)}/link`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ target_id: targetSel.value, relation: relSel.value }),
        });
        if (!r.ok) { const err = await r.json(); throw new Error(err.detail || r.statusText); }
        this._showToast('Link added', 'success');
        this._openProductDetail(slug);
      } catch (err) { this._showToast(`Add link failed: ${err.message}`, 'error'); }
    });
    row.appendChild(saveBtn);

    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'kr-remove-btn';
    cancelBtn.textContent = '\u00d7';
    cancelBtn.addEventListener('click', (e) => { e.stopPropagation(); row.remove(); });
    row.appendChild(cancelBtn);

    container.appendChild(row);
    targetSel.focus();
  }

  _makeIssueFieldEditable(el, slug, issueId, fieldName, fullData) {
    el.style.cursor = 'pointer';
    el.title = '点击编辑';
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      if (el.querySelector('input, textarea')) return;
      const current = el.textContent;
      const isLong = fieldName === 'description';
      const input = document.createElement(isLong ? 'textarea' : 'input');
      input.className = 'inline-edit-input';
      input.value = current === '(no description)' ? '' : current;
      if (isLong) input.rows = 3;
      el.textContent = '';
      el.appendChild(input);
      input.focus();
      const save = () => {
        const val = input.value.trim();
        el.textContent = val || current;
        if (val && val !== current) {
          fetch(`/api/product/${encodeURIComponent(slug)}/issue/${encodeURIComponent(issueId)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ [fieldName]: val }),
          }).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); }).catch(err => { console.error('Issue save failed:', err); el.textContent = current; });
        }
      };
      input.addEventListener('blur', save);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !isLong) { e.preventDefault(); save(); }
        if (e.key === 'Escape') el.textContent = current;
      });
    });
  }

  _showNewIssueInline(container, slug, fullData) {
    if (container.querySelector('.issue-inline-add')) return;
    const row = document.createElement('div');
    row.className = 'issue-inline-add';
    row.innerHTML = `
      <input type="text" class="form-input issue-new-title" placeholder="任务项标题" />
      <textarea class="form-input issue-new-desc" rows="2" placeholder="描述（选填）"></textarea>
      <div class="issue-new-row">
        <select class="form-input issue-new-priority" style="width:auto">
          <option value="P0">P0</option><option value="P1">P1</option>
          <option value="P2" selected>P2</option><option value="P3">P3</option>
        </select>
        <input type="number" class="form-input issue-new-sp" placeholder="故事点" style="width:60px" />
        <select class="form-input issue-new-sprint" style="width:auto">
          <option value="">No Sprint</option>
        </select>
        <button class="btn-small issue-new-save">Create</button>
        <button class="kr-remove-btn issue-new-cancel">&times;</button>
      </div>
    `;
    // Populate sprint picker from available sprints
    const sprintSel = row.querySelector('.issue-new-sprint');
    fetch(`/api/product/${encodeURIComponent(slug)}/sprints`)
      .then(r => r.json())
      .then(sprints => {
        for (const s of sprints.filter(s => s.status !== 'closed')) {
          const opt = document.createElement('option');
          opt.value = s.id;
          opt.textContent = `${s.name}${s.status === 'active' ? '（进行中）' : ''}`;
          sprintSel.appendChild(opt);
        }
      })
      .catch(err => console.warn('加载冲刺失败：', err));
    row.querySelector('.issue-new-cancel').addEventListener('click', () => row.remove());
    row.querySelector('.issue-new-save').addEventListener('click', async () => {
      const title = row.querySelector('.issue-new-title').value.trim();
      if (!title) return;
      const desc = row.querySelector('.issue-new-desc').value.trim();
      const priority = row.querySelector('.issue-new-priority').value;
      const sp = parseInt(row.querySelector('.issue-new-sp')?.value) || null;
      const sprint = row.querySelector('.issue-new-sprint')?.value?.trim() || null;
      await fetch(`/api/product/${encodeURIComponent(slug)}/issue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, description: desc, priority, created_by: 'ceo', story_points: sp, sprint }),
      });
      this._openProductDetail(slug);
    });
    container.insertBefore(row, container.firstChild);
    row.querySelector('.issue-new-title').focus();
  }

  _renderProductProjects(projects, container) {
    if (projects.length === 0) {
      container.innerHTML = '<div class="task-empty">这个产品还没有关联项目</div>';
      return;
    }
    const sorted = this._sortProjectsNewestFirst(projects);
    for (const p of sorted) {
      const card = this._renderProjectCard(p);
      card.addEventListener('click', () => {
        document.getElementById('product-modal').classList.add('hidden');
      });
      container.appendChild(card);
    }
  }

  // ---------------------------------------------------------------------------
  // Kanban Board Tab
  // ---------------------------------------------------------------------------

  _renderProductKanban(slug, container, fullData) {
    container.innerHTML = '<div class="loading-text">正在加载看板…</div>';
    fetch(`/api/product/${encodeURIComponent(slug)}/kanban`)
      .then(r => r.json())
      .then(data => {
        container.innerHTML = '';
        const board = document.createElement('div');
        board.className = 'kanban-board';

        const statusLabels = {
          backlog: 'Backlog',
          planned: 'Planned',
          in_progress: '进行中',
          in_review: 'In Review',
          done: 'Done',
          released: 'Released',
        };
        const blockedSet = new Set(data.blocked_ids || []);

        for (const [status, label] of Object.entries(statusLabels)) {
          const col = document.createElement('div');
          col.className = 'kanban-column';
          col.dataset.status = status;

          const colHeader = document.createElement('div');
          colHeader.className = 'kanban-column-header';
          const items = data.columns[status] || [];
          colHeader.textContent = `${label}（${items.length}）`;
          col.appendChild(colHeader);

          const cardList = document.createElement('div');
          cardList.className = 'kanban-card-list';

          // Drag-drop: allow dropping on column
          cardList.addEventListener('dragover', (e) => { e.preventDefault(); cardList.classList.add('kanban-drop-target'); });
          cardList.addEventListener('dragleave', () => cardList.classList.remove('kanban-drop-target'));
          cardList.addEventListener('drop', (e) => {
            e.preventDefault();
            cardList.classList.remove('kanban-drop-target');
            const issueId = e.dataTransfer.getData('text/plain');
            if (issueId) {
              fetch(`/api/product/${encodeURIComponent(slug)}/issue/${encodeURIComponent(issueId)}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ status }),
              }).then(() => this._renderProductKanban(slug, container, fullData));
            }
          });

          for (const issue of items) {
            const card = document.createElement('div');
            card.className = `kanban-card priority-${(issue.priority || 'p2').toLowerCase()}`;
            card.draggable = true;
            card.dataset.issueId = issue.id;
            if (blockedSet.has(issue.id)) card.classList.add('kanban-blocked');

            card.addEventListener('dragstart', (e) => {
              e.dataTransfer.setData('text/plain', issue.id);
              card.classList.add('dragging');
            });
            card.addEventListener('dragend', () => card.classList.remove('dragging'));

            const priTag = document.createElement('span');
            priTag.className = `kanban-priority priority-${(issue.priority || 'p2').toLowerCase()}`;
            priTag.textContent = issue.priority || 'P2';

            const title = document.createElement('span');
            title.className = 'kanban-card-title';
            title.textContent = issue.title;

            const meta = document.createElement('div');
            meta.className = 'kanban-card-meta';
            if (issue.assignee_id) {
              meta.textContent = issue.assignee_id;
            }
            if (issue.story_points) {
              const sp = document.createElement('span');
              sp.className = 'kanban-sp';
              sp.textContent = `${issue.story_points} 点`;
              meta.appendChild(sp);
            }
            if (blockedSet.has(issue.id)) {
              const lock = document.createElement('span');
              lock.className = 'kanban-blocked-icon';
              lock.textContent = '🔒';
              lock.title = '被依赖项阻塞';
              meta.appendChild(lock);
            }

            card.appendChild(priTag);
            card.appendChild(title);
            card.appendChild(meta);
            cardList.appendChild(card);
          }

          col.appendChild(cardList);
          board.appendChild(col);
        }

        container.appendChild(board);
      })
      .catch(err => { container.innerHTML = `<div class="error-text">看板加载失败：${err.message}</div>`; });
  }

  // ---------------------------------------------------------------------------
  // Roadmap Timeline Tab
  // ---------------------------------------------------------------------------

  _renderProductRoadmap(slug, container) {
    container.innerHTML = '<div class="loading-text">正在加载路线图…</div>';
    fetch(`/api/product/${encodeURIComponent(slug)}/roadmap`)
      .then(r => r.json())
      .then(data => {
        container.innerHTML = '';

        // Sprint section (always visible — has create button)
        {
          const section = document.createElement('div');
          section.className = 'roadmap-section';
          const hdr = document.createElement('div');
          hdr.style.display = 'flex';
          hdr.style.alignItems = 'center';
          hdr.style.justifyContent = 'space-between';
          const h = document.createElement('h3');
          h.textContent = 'Sprints';
          h.style.margin = '0';
          hdr.appendChild(h);
          const newBtn = document.createElement('button');
          newBtn.className = 'btn-small';
          newBtn.textContent = '+ 新建迭代';
          newBtn.addEventListener('click', () => this._showNewSprintForm(section, slug));
          hdr.appendChild(newBtn);
          section.appendChild(hdr);

          const timeline = document.createElement('div');
          timeline.className = 'roadmap-timeline';

          if (data.sprints.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'task-empty';
            empty.textContent = '还没有迭代。点「+ 新建迭代」规划第一个迭代。';
            timeline.appendChild(empty);
          }

          for (const s of data.sprints) {
            const bar = document.createElement('div');
            bar.className = `roadmap-sprint-bar roadmap-status-${s.status}`;

            const topRow = document.createElement('div');
            topRow.style.display = 'flex';
            topRow.style.alignItems = 'center';
            topRow.style.justifyContent = 'space-between';

            const label = document.createElement('div');
            label.className = 'roadmap-bar-label';
            label.textContent = `${s.name}（${s.issue_count} 个任务项）`;
            topRow.appendChild(label);

            // Sprint action buttons
            const actions = document.createElement('div');
            actions.className = 'sprint-actions';
            if (s.status === 'planning') {
              const editBtn = document.createElement('button');
              editBtn.className = 'sprint-action-btn';
              editBtn.textContent = '编辑';
              editBtn.addEventListener('click', () => this._showEditSprintForm(bar, slug, s));
              actions.appendChild(editBtn);
              const startBtn = document.createElement('button');
              startBtn.className = 'sprint-action-btn';
              startBtn.textContent = 'Start';
              startBtn.addEventListener('click', async () => {
                try {
                  const r = await fetch(`/api/product/${encodeURIComponent(slug)}/sprint/${encodeURIComponent(s.id)}/start`, { method: 'POST' });
                  if (!r.ok) { const err = await r.json(); throw new Error(err.detail || r.statusText); }
                  this._showToast('Sprint started', 'success');
                  this._renderProductRoadmap(slug, container);
                } catch (err) { this._showToast(`Start failed: ${err.message}`, 'error'); }
              });
              actions.appendChild(startBtn);
              const delBtn = document.createElement('button');
              delBtn.className = 'sprint-action-btn danger';
              delBtn.textContent = '删除';
              delBtn.addEventListener('click', async () => {
                if (!confirm(`Delete sprint "${s.name}"?`)) return;
                try {
                  const r = await fetch(`/api/product/${encodeURIComponent(slug)}/sprint/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
                  if (!r.ok) { const err = await r.json(); throw new Error(err.detail || r.statusText); }
                  this._showToast('Sprint deleted', 'success');
                  this._renderProductRoadmap(slug, container);
                } catch (err) { this._showToast(`Delete failed: ${err.message}`, 'error'); }
              });
              actions.appendChild(delBtn);
            } else if (s.status === 'active') {
              const closeBtn = document.createElement('button');
              closeBtn.className = 'sprint-action-btn';
              closeBtn.textContent = '关闭';
              closeBtn.addEventListener('click', async () => {
                try {
                  const r = await fetch(`/api/product/${encodeURIComponent(slug)}/sprint/${encodeURIComponent(s.id)}/close`, { method: 'POST' });
                  if (!r.ok) { const err = await r.json(); throw new Error(err.detail || r.statusText); }
                  this._showToast('Sprint closed', 'success');
                  this._renderProductRoadmap(slug, container);
                } catch (err) { this._showToast(`Close failed: ${err.message}`, 'error'); }
              });
              actions.appendChild(closeBtn);
            }
            topRow.appendChild(actions);
            bar.appendChild(topRow);

            const dates = document.createElement('div');
            dates.className = 'roadmap-bar-dates';
            dates.textContent = `${s.start_date} → ${s.end_date}`;

            const statusBadge = document.createElement('span');
            statusBadge.className = `roadmap-status-badge roadmap-status-${s.status}`;
            statusBadge.textContent = s.status;

            bar.appendChild(dates);
            bar.appendChild(statusBadge);
            if (s.goal) {
              const goal = document.createElement('div');
              goal.className = 'roadmap-goal';
              goal.textContent = s.goal;
              bar.appendChild(goal);
            }
            timeline.appendChild(bar);
          }
          section.appendChild(timeline);
          container.appendChild(section);
        }

        // Versions section
        if (data.versions.length) {
          const section = document.createElement('div');
          section.className = 'roadmap-section';
          const h = document.createElement('h3');
          h.textContent = 'Releases';
          section.appendChild(h);

          for (const v of data.versions) {
            const row = document.createElement('div');
            row.className = 'roadmap-version-row';

            const ver = document.createElement('span');
            ver.className = 'roadmap-version-tag';
            ver.textContent = `v${v.version}`;

            const date = document.createElement('span');
            date.className = 'roadmap-version-date';
            date.textContent = v.released_at ? v.released_at.split('T')[0] : '';

            const count = document.createElement('span');
            count.className = 'roadmap-version-count';
            count.textContent = `已解决 ${v.resolved_count} 个任务项`;

            row.appendChild(ver);
            row.appendChild(date);
            row.appendChild(count);
            section.appendChild(row);
          }
          container.appendChild(section);
        }

        // Milestoned issues
        if (data.milestoned_issues.length) {
          const section = document.createElement('div');
          section.className = 'roadmap-section';
          const h = document.createElement('h3');
          h.textContent = '里程碑任务项';
          section.appendChild(h);

          // Group by milestone_version
          const groups = {};
          for (const i of data.milestoned_issues) {
            const mv = i.milestone_version;
            if (!groups[mv]) groups[mv] = [];
            groups[mv].push(i);
          }

          for (const [ver, items] of Object.entries(groups).sort()) {
            const group = document.createElement('div');
            group.className = 'roadmap-milestone-group';

            const gh = document.createElement('div');
            gh.className = 'roadmap-milestone-header';
            gh.textContent = `v${ver}（${items.length} 个任务项）`;
            group.appendChild(gh);

            for (const item of items) {
              const row = document.createElement('div');
              row.className = `roadmap-issue-row priority-${(item.priority || 'p2').toLowerCase()}`;
              row.innerHTML = `<span class="roadmap-issue-pri">[${item.priority}]</span> ${item.title} <span class="roadmap-issue-status">${item.status}</span>`;
              group.appendChild(row);
            }

            section.appendChild(group);
          }
          container.appendChild(section);
        }
      })
      .catch(err => { container.innerHTML = `<div class="error-text">路线图加载失败：${err.message}</div>`; });
  }

  _showNewSprintForm(section, slug) {
    if (section.querySelector('.sprint-inline-add')) return;
    const form = document.createElement('div');
    form.className = 'sprint-inline-add';
    form.innerHTML = `
      <input type="text" class="form-input sprint-new-name" placeholder="迭代名称" />
      <input type="text" class="form-input sprint-new-goal" placeholder="目标（选填）" />
      <div class="sprint-form-row">
        <label style="color:var(--text-dim);font-size:calc(5px + var(--font-boost))">Start:</label>
        <input type="date" class="form-input sprint-new-start" style="width:auto" />
        <label style="color:var(--text-dim);font-size:calc(5px + var(--font-boost))">End:</label>
        <input type="date" class="form-input sprint-new-end" style="width:auto" />
      </div>
      <div class="sprint-form-row">
        <input type="number" class="form-input sprint-new-capacity" placeholder="容量（点）" style="width:80px" />
        <span class="sprint-suggested-capacity" style="color:var(--text-dim);font-size:calc(5px + var(--font-boost));margin-left:4px"></span>
        <button class="btn-small sprint-save-btn">Create</button>
        <button class="kr-remove-btn sprint-cancel-btn">&times;</button>
      </div>
    `;
    // Show suggested capacity if available
    fetch(`/api/product/${encodeURIComponent(slug)}/sprint/suggest-capacity`)
      .then(r => r.json())
      .then(d => {
        if (d.suggested_capacity != null) {
          const hint = form.querySelector('.sprint-suggested-capacity');
          hint.textContent = `（建议容量：${d.suggested_capacity} 点）`;
          hint.style.cursor = 'pointer';
          hint.title = '点一下使用建议容量';
          hint.addEventListener('click', () => {
            form.querySelector('.sprint-new-capacity').value = d.suggested_capacity;
          });
        }
      })
      .catch(err => console.warn('Failed to load suggested capacity:', err));
    // Default dates: today → +14 days
    const today = new Date();
    const end = new Date(today);
    end.setDate(end.getDate() + 14);
    form.querySelector('.sprint-new-start').value = today.toISOString().split('T')[0];
    form.querySelector('.sprint-new-end').value = end.toISOString().split('T')[0];

    form.querySelector('.sprint-cancel-btn').addEventListener('click', () => form.remove());
    form.querySelector('.sprint-save-btn').addEventListener('click', async () => {
      const name = form.querySelector('.sprint-new-name').value.trim();
      if (!name) { this._showToast('冲刺名称不能为空', 'warning'); return; }
      const start_date = form.querySelector('.sprint-new-start').value;
      const end_date = form.querySelector('.sprint-new-end').value;
      if (!start_date || !end_date) { this._showToast('Dates are required', 'warning'); return; }
      const goal = form.querySelector('.sprint-new-goal').value.trim();
      const capacity = parseInt(form.querySelector('.sprint-new-capacity').value) || null;
      try {
        const r = await fetch(`/api/product/${encodeURIComponent(slug)}/sprint`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, start_date, end_date, goal, capacity }),
        });
        if (!r.ok) { const err = await r.json(); throw new Error(err.detail || r.statusText); }
        this._showToast('Sprint created', 'success');
        this._openProductDetail(slug);
      } catch (err) { this._showToast(`Create failed: ${err.message}`, 'error'); }
    });

    // Insert after the header
    const timeline = section.querySelector('.roadmap-timeline');
    section.insertBefore(form, timeline);
    form.querySelector('.sprint-new-name').focus();
  }

  _showEditSprintForm(barEl, slug, sprint) {
    if (barEl.querySelector('.sprint-inline-add')) return;
    const form = document.createElement('div');
    form.className = 'sprint-inline-add';
    form.innerHTML = `
      <input type="text" class="form-input sprint-edit-name" value="${this._escHtml(sprint.name)}" />
      <input type="text" class="form-input sprint-edit-goal" value="${this._escHtml(sprint.goal || '')}" placeholder="Goal" />
      <div class="sprint-form-row">
        <label style="color:var(--text-dim);font-size:calc(5px + var(--font-boost))">Start:</label>
        <input type="date" class="form-input sprint-edit-start" value="${sprint.start_date || ''}" style="width:auto" />
        <label style="color:var(--text-dim);font-size:calc(5px + var(--font-boost))">End:</label>
        <input type="date" class="form-input sprint-edit-end" value="${sprint.end_date || ''}" style="width:auto" />
      </div>
      <div class="sprint-form-row">
        <input type="number" class="form-input sprint-edit-capacity" value="${sprint.capacity || ''}" placeholder="Capacity" style="width:80px" />
        <button class="btn-small sprint-edit-save">Save</button>
        <button class="kr-remove-btn sprint-edit-cancel">&times;</button>
      </div>
    `;
    form.querySelector('.sprint-edit-cancel').addEventListener('click', () => form.remove());
    form.querySelector('.sprint-edit-save').addEventListener('click', async () => {
      const updates = {
        name: form.querySelector('.sprint-edit-name').value.trim(),
        goal: form.querySelector('.sprint-edit-goal').value.trim(),
        start_date: form.querySelector('.sprint-edit-start').value,
        end_date: form.querySelector('.sprint-edit-end').value,
      };
      const cap = parseInt(form.querySelector('.sprint-edit-capacity').value);
      if (!isNaN(cap)) updates.capacity = cap;
      if (!updates.name) { this._showToast('冲刺名称不能为空', 'warning'); return; }
      try {
        const r = await fetch(`/api/product/${encodeURIComponent(slug)}/sprint/${encodeURIComponent(sprint.id)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(updates),
        });
        if (!r.ok) { const err = await r.json(); throw new Error(err.detail || r.statusText); }
        this._showToast('Sprint updated', 'success');
        this._openProductDetail(slug);
      } catch (err) { this._showToast(`Update failed: ${err.message}`, 'error'); }
    });
    barEl.appendChild(form);
    form.querySelector('.sprint-edit-name').focus();
  }

  // ---------------------------------------------------------------------------
  // Activity Feed Tab
  // ---------------------------------------------------------------------------

  _renderProductActivity(slug, container) {
    container.innerHTML = '<div class="loading-text">正在加载动态…</div>';
    fetch(`/api/product/${encodeURIComponent(slug)}/activity?limit=100`)
      .then(r => r.json())
      .then(entries => {
        container.innerHTML = '';

        if (!entries.length) {
          container.innerHTML = '<div class="task-empty">还没有任何动态。</div>';
          return;
        }

        const feed = document.createElement('div');
        feed.className = 'activity-feed';

        const eventIcons = {
          issue_created: '📋',
          issue_closed: '✅',
          issue_assigned: '👤',
          sprint_created: '🏃',
          sprint_closed: '🏁',
          version_released: '🚀',
          review_created: '📝',
          review_completed: '☑️',
          kr_updated: '📊',
        };

        for (const entry of entries) {
          const item = document.createElement('div');
          item.className = 'activity-item';

          const icon = document.createElement('span');
          icon.className = 'activity-icon';
          icon.textContent = eventIcons[entry.event_type] || '•';

          const content = document.createElement('div');
          content.className = 'activity-content';

          const headerLine = document.createElement('div');
          headerLine.className = 'activity-header';
          const typeLabel = document.createElement('span');
          typeLabel.className = 'activity-type';
          typeLabel.textContent = (entry.event_type || '').replace(/_/g, ' ');
          const actor = document.createElement('span');
          actor.className = 'activity-actor';
          actor.textContent = entry.actor || '';
          headerLine.appendChild(typeLabel);
          headerLine.appendChild(actor);

          const detail = document.createElement('div');
          detail.className = 'activity-detail';
          detail.textContent = entry.detail || '';

          const ts = document.createElement('div');
          ts.className = 'activity-ts';
          if (entry.ts) {
            const d = new Date(entry.ts);
            ts.textContent = d.toLocaleString();
          }

          content.appendChild(headerLine);
          content.appendChild(detail);
          content.appendChild(ts);

          item.appendChild(icon);
          item.appendChild(content);
          feed.appendChild(item);
        }

        container.appendChild(feed);
      })
      .catch(err => { container.innerHTML = `<div class="error-text">动态加载失败：${err.message}</div>`; });
  }

  // ---------------------------------------------------------------------------
  // Reviews Tab
  // ---------------------------------------------------------------------------

  _renderProductReviews(reviews, slug, container) {
    container.innerHTML = '';

    // Create Review button
    const toolbar = document.createElement('div');
    toolbar.className = 'issue-toolbar';
    const createBtn = document.createElement('button');
    createBtn.className = 'btn-small';
    createBtn.textContent = '+ 创建评审';
    createBtn.addEventListener('click', async () => {
      try {
        const r = await fetch(`/api/product/${encodeURIComponent(slug)}/review`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ trigger: 'manual', owner: '' }),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        this._showToast('Review created', 'success');
        this._openProductDetail(slug);
      } catch (err) { this._showToast(`Failed: ${err.message}`, 'error'); }
    });
    toolbar.appendChild(createBtn);
    container.appendChild(toolbar);

    if (!reviews.length) {
      const emptyMsg = document.createElement('div');
      emptyMsg.className = 'task-empty';
      emptyMsg.textContent = '还没有评审。';
      container.appendChild(emptyMsg);
      return;
    }

    // Group: open first, then completed
    const open = reviews.filter(r => r.status === 'open');
    const completed = reviews.filter(r => r.status === 'completed');

    for (const group of [{ label: 'Open', items: open }, { label: '已完成', items: completed }]) {
      if (!group.items.length) continue;
      const heading = document.createElement('div');
      heading.className = 'product-section-label';
      heading.textContent = `${group.label}（${group.items.length}）`;
      container.appendChild(heading);

      for (const rev of group.items) {
        const card = document.createElement('div');
        card.className = `review-card ${rev.status === 'completed' ? 'review-completed' : ''}`;

        const header = document.createElement('div');
        header.className = 'review-card-header';
        const trigger = rev.trigger || 'manual';
        const dateStr = rev.created_at ? new Date(rev.created_at).toLocaleDateString() : '';
        let headerHtml = `<span class="review-trigger">${this._escHtml(trigger)}</span> <span class="review-date">${dateStr}</span>`;
        if (rev.owner) headerHtml += ` <span class="review-owner">Owner: ${this._escHtml(rev.owner)}</span>`;
        header.innerHTML = headerHtml;
        card.appendChild(header);

        // Checklist items
        const itemsList = document.createElement('div');
        itemsList.className = 'review-items';
        for (const item of (rev.items || [])) {
          const row = document.createElement('div');
          row.className = 'review-item-row';
          const checkbox = document.createElement('input');
          checkbox.type = 'checkbox';
          checkbox.checked = !!item.checked;
          checkbox.disabled = rev.status === 'completed';
          checkbox.addEventListener('change', async () => {
            try {
              const r = await fetch(`/api/product/${encodeURIComponent(slug)}/review/${encodeURIComponent(rev.id)}/item/${encodeURIComponent(item.key)}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ checked: checkbox.checked }),
              });
              if (!r.ok) throw new Error(`HTTP ${r.status}`);
            } catch (err) {
              checkbox.checked = !checkbox.checked;
              this._showToast(`Failed: ${err.message}`, 'error');
            }
          });
          const label = document.createElement('span');
          label.className = item.checked ? 'review-item-checked' : '';
          label.textContent = item.label || item.key;
          row.appendChild(checkbox);
          row.appendChild(label);
          itemsList.appendChild(row);
        }
        card.appendChild(itemsList);

        // Complete button for open reviews
        if (rev.status === 'open') {
          const completeBtn = document.createElement('button');
          completeBtn.className = 'btn-small';
          completeBtn.textContent = '完成评审';
          completeBtn.addEventListener('click', async () => {
            try {
              const r = await fetch(`/api/product/${encodeURIComponent(slug)}/review/${encodeURIComponent(rev.id)}/complete`, { method: 'POST' });
              if (!r.ok) { const err = await r.json(); throw new Error(err.detail || r.statusText); }
              this._showToast('Review completed', 'success');
              this._openProductDetail(slug);
            } catch (err) { this._showToast(`Failed: ${err.message}`, 'error'); }
          });
          card.appendChild(completeBtn);
        }

        container.appendChild(card);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Release Version Form
  // ---------------------------------------------------------------------------

  _showReleaseVersionForm(container, slug) {
    if (container.querySelector('.release-form')) return;
    const form = document.createElement('div');
    form.className = 'release-form sprint-inline-add';

    // Show done issues that can be released
    fetch(`/api/product/${encodeURIComponent(slug)}/detail`)
      .then(r => r.json())
      .then(data => {
        const doneIssues = (data.issues || []).filter(i => i.status === 'done');
        if (!doneIssues.length) {
          form.innerHTML = '<div class="task-empty">没有已完成（DONE）的任务项可以发布。</div>';
          const closeBtn = document.createElement('button');
          closeBtn.className = 'kr-remove-btn';
          closeBtn.innerHTML = '&times;';
          closeBtn.addEventListener('click', () => form.remove());
          form.appendChild(closeBtn);
          return;
        }

        const label = document.createElement('div');
        label.style.cssText = 'color:var(--text-dim);font-size:calc(5px + var(--font-boost));margin-bottom:4px';
        label.textContent = `选择要纳入本次发布的任务项（已完成 ${doneIssues.length} 个）：`;
        form.appendChild(label);

        const checkboxes = [];
        for (const issue of doneIssues) {
          const row = document.createElement('div');
          row.className = 'review-item-row';
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = true;
          cb.dataset.issueId = issue.id;
          checkboxes.push(cb);
          const text = document.createElement('span');
          text.textContent = `[${issue.priority || 'P2'}] ${issue.title}`;
          row.appendChild(cb);
          row.appendChild(text);
          form.appendChild(row);
        }

        const bumpRow = document.createElement('div');
        bumpRow.className = 'sprint-form-row';
        bumpRow.style.marginTop = '6px';
        const bumpLabel = document.createElement('label');
        bumpLabel.style.cssText = 'color:var(--text-dim);font-size:calc(5px + var(--font-boost))';
        bumpLabel.textContent = '版本号递增：';
        const bumpSel = document.createElement('select');
        bumpSel.className = 'form-input';
        bumpSel.style.width = 'auto';
        bumpSel.innerHTML = '<option value="patch">补丁版（Patch）</option><option value="minor">次版本（Minor）</option><option value="major">主版本（Major）</option>';
        bumpRow.appendChild(bumpLabel);
        bumpRow.appendChild(bumpSel);

        const releaseBtn = document.createElement('button');
        releaseBtn.className = 'btn-small';
        releaseBtn.textContent = 'Release';
        releaseBtn.addEventListener('click', async () => {
          const selectedIds = checkboxes.filter(cb => cb.checked).map(cb => cb.dataset.issueId);
          if (!selectedIds.length) { this._showToast('Select at least one issue', 'warning'); return; }
          try {
            const r = await fetch(`/api/product/${encodeURIComponent(slug)}/release`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ resolved_issue_ids: selectedIds, bump: bumpSel.value }),
            });
            if (!r.ok) { const err = await r.json(); throw new Error(err.detail || r.statusText); }
            const result = await r.json();
            this._showToast(`Released v${result.version}`, 'success');
            this._openProductDetail(slug);
          } catch (err) { this._showToast(`Release failed: ${err.message}`, 'error'); }
        });
        bumpRow.appendChild(releaseBtn);

        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'kr-remove-btn';
        cancelBtn.innerHTML = '&times;';
        cancelBtn.addEventListener('click', () => form.remove());
        bumpRow.appendChild(cancelBtn);
        form.appendChild(bumpRow);
      });

    container.appendChild(form);
  }

  _doUpdateProjectsPanel() {
    const panel = document.getElementById('projects-panel-list');
    if (!panel) return;
    fetch('/api/products/panel')
      .then(r => r.json())
      .then(data => {
        const products = data.products || [];
        const orphans = data.orphan_projects || [];

        if (products.length === 0 && orphans.length === 0) {
          panel.innerHTML = '<div class="task-empty">暂无产品或项目</div>';
          return;
        }

        // Save expand/collapse state before re-render
        const expandState = {};
        panel.querySelectorAll('.product-group').forEach(g => {
          const id = g.dataset.productId;
          if (id) {
            expandState[id] = {
              main: !g.classList.contains('collapsed'),
              okr: !g.querySelector('.product-okr-section')?.classList.contains('collapsed'),
              issues: !g.querySelector('.product-issues-section')?.classList.contains('collapsed'),
              projects: !g.querySelector('.product-projects-section')?.classList.contains('collapsed'),
            };
          }
        });

        const frag = document.createDocumentFragment();

        // Render each product group
        for (const item of products) {
          const prod = item.product;
          const prodId = prod.id || prod.slug;
          const state = expandState[prodId] || { main: true, okr: false, issues: true, projects: true };

          const group = document.createElement('div');
          group.className = `product-group${state.main ? '' : ' collapsed'}`;
          group.dataset.productId = prodId;

          // Product header
          const header = document.createElement('div');
          header.className = 'product-group-header';
          const version = prod.current_version ? ` (v${this._escHtml(prod.current_version)})` : '';
          const statusBadge = prod.status === 'active' ? '\u25CF' : prod.status === 'planning' ? '\u25CB' : '\u25C6';
          const planningIndicator = prod.status === 'planning' ? '<span class="product-planning-indicator">PLANNING</span>' : '';
          header.innerHTML = `
            <span class="product-expand-arrow">${state.main ? '\u25BE' : '\u25B8'}</span>
            <span class="product-status-dot status-${this._escHtml(prod.status || 'active')}">${statusBadge}</span>
            <span class="product-group-name">${this._escHtml(prod.name)}${version}</span>
            ${planningIndicator}
          `;
          if (prod.status === 'active' && prod.owner_id) {
            const ownerEl = document.createElement('span');
            ownerEl.className = 'product-owner-indicator';
            ownerEl.textContent = `\u2192 ${prod.owner_id}`;
            ownerEl.title = '产品负责人';
            header.appendChild(ownerEl);
          }
          const detailBtn = document.createElement('button');
          detailBtn.className = 'product-detail-btn';
          detailBtn.textContent = '\u22EF';
          detailBtn.title = '产品详情';
          detailBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this._openProductDetail(prod.slug);
          });
          header.appendChild(detailBtn);

          header.addEventListener('click', () => {
            group.classList.toggle('collapsed');
            const arrow = header.querySelector('.product-expand-arrow');
            arrow.textContent = group.classList.contains('collapsed') ? '\u25B8' : '\u25BE';
          });
          group.appendChild(header);

          // Product body (collapsible)
          const body = document.createElement('div');
          body.className = 'product-group-body';

          // === OKR Section ===
          const krs = prod.key_results || [];
          if (krs.length > 0) {
            const okrSection = document.createElement('div');
            okrSection.className = `product-okr-section product-subsection${state.okr ? '' : ' collapsed'}`;
            const okrHeader = document.createElement('div');
            okrHeader.className = 'product-subsection-header';
            okrHeader.innerHTML = `<span class="subsection-arrow">${state.okr ? '\u25BE' : '\u25B8'}</span> OKR 进度`;
            okrHeader.addEventListener('click', (e) => {
              e.stopPropagation();
              okrSection.classList.toggle('collapsed');
              okrHeader.querySelector('.subsection-arrow').textContent = okrSection.classList.contains('collapsed') ? '\u25B8' : '\u25BE';
            });
            okrSection.appendChild(okrHeader);

            const okrBody = document.createElement('div');
            okrBody.className = 'product-subsection-body';
            for (const kr of krs) {
              const target = kr.target || 0;
              const current = kr.current || 0;
              const pct = target > 0 ? Math.min(100, (current / target) * 100) : 0;
              const unit = kr.unit ? ` ${this._escHtml(kr.unit)}` : '';
              const krEl = document.createElement('div');
              krEl.className = 'product-kr-item';
              krEl.innerHTML = `
                <div class="kr-title">${this._escHtml(kr.title)}</div>
                <div class="kr-progress">
                  <div class="kr-progress-track"><div class="kr-progress-bar" style="width:${pct}%"></div></div>
                  <span class="kr-progress-text">${current}/${target}${unit} (${pct.toFixed(0)}%)</span>
                </div>
              `;
              okrBody.appendChild(krEl);
            }
            okrSection.appendChild(okrBody);
            body.appendChild(okrSection);
          }

          // === Issues Section ===
          const issues = item.issues || [];
          const issueCount = item.issue_count || issues.length;
          if (issueCount > 0) {
            const issueSection = document.createElement('div');
            issueSection.className = `product-issues-section product-subsection${state.issues ? '' : ' collapsed'}`;
            const issueHeader = document.createElement('div');
            issueHeader.className = 'product-subsection-header';
            issueHeader.innerHTML = `<span class="subsection-arrow">${state.issues ? '\u25BE' : '\u25B8'}</span> 任务项（${issueCount} 个未完成）`;
            issueHeader.addEventListener('click', (e) => {
              e.stopPropagation();
              issueSection.classList.toggle('collapsed');
              issueHeader.querySelector('.subsection-arrow').textContent = issueSection.classList.contains('collapsed') ? '\u25B8' : '\u25BE';
            });
            issueSection.appendChild(issueHeader);

            const issueBody = document.createElement('div');
            issueBody.className = 'product-subsection-body';
            for (const issue of issues) {
              const issueEl = document.createElement('div');
              const priClass = (issue.priority || 'P2').toLowerCase();
              issueEl.className = `product-issue-item priority-${priClass}`;
              issueEl.innerHTML = `
                <span class="issue-priority">[${this._escHtml(issue.priority || 'P2')}]</span>
                <span class="issue-title">${this._escHtml(issue.title)}</span>
              `;
              issueBody.appendChild(issueEl);
            }
            issueSection.appendChild(issueBody);
            body.appendChild(issueSection);
          }

          // === Projects Section ===
          const projects = this._sortProjectsNewestFirst(item.projects || []);
          if (projects.length > 0) {
            const projSection = document.createElement('div');
            projSection.className = `product-projects-section product-subsection${state.projects ? '' : ' collapsed'}`;
            const projHeader = document.createElement('div');
            projHeader.className = 'product-subsection-header';
            projHeader.innerHTML = `<span class="subsection-arrow">${state.projects ? '\u25BE' : '\u25B8'}</span> 项目（${projects.length}）`;
            projHeader.addEventListener('click', (e) => {
              e.stopPropagation();
              projSection.classList.toggle('collapsed');
              projHeader.querySelector('.subsection-arrow').textContent = projSection.classList.contains('collapsed') ? '\u25B8' : '\u25BE';
            });
            projSection.appendChild(projHeader);

            const projBody = document.createElement('div');
            projBody.className = 'product-subsection-body';
            for (const p of projects) {
              projBody.appendChild(this._renderProjectCard(p));
            }
            projSection.appendChild(projBody);
            body.appendChild(projSection);
          }

          group.appendChild(body);
          frag.appendChild(group);
        }

        // === Orphan projects ===
        if (orphans.length > 0) {
          const orphanState = expandState['_orphan'] || { main: true };
          const group = document.createElement('div');
          group.className = `product-group orphan-group${orphanState.main ? '' : ' collapsed'}`;
          group.dataset.productId = '_orphan';

          const header = document.createElement('div');
          header.className = 'product-group-header orphan-header';
          header.innerHTML = `
            <span class="product-expand-arrow">${orphanState.main ? '\u25BE' : '\u25B8'}</span>
            <span class="product-group-name">\u672A\u5F52\u7C7B (${orphans.length})</span>
          `;
          header.addEventListener('click', () => {
            group.classList.toggle('collapsed');
            header.querySelector('.product-expand-arrow').textContent = group.classList.contains('collapsed') ? '\u25B8' : '\u25BE';
          });
          group.appendChild(header);

          const body = document.createElement('div');
          body.className = 'product-group-body';
          const sorted = this._sortProjectsNewestFirst(orphans);
          for (const p of sorted) {
            body.appendChild(this._renderProjectCard(p));
          }
          group.appendChild(body);
          frag.appendChild(group);
        }

        panel.innerHTML = '';
        panel.appendChild(frag);
        this._overlaySessionPendingBadges(panel);
        this._overlayTaskProgress(panel);
      })
      .catch(err => {
        console.error('[updateProjectsPanel] failed:', err);
        // Fallback: try old endpoint
        this._doUpdateProjectsPanelLegacy();
      });
  }

  _doUpdateProjectsPanelLegacy() {
    const panel = document.getElementById('projects-panel-list');
    if (!panel) return;
    fetch('/api/projects/named')
      .then(r => r.json())
      .then(data => {
        const projects = this._sortProjectsNewestFirst(data.projects || []);
        if (projects.length === 0) {
          panel.innerHTML = '<div class="task-empty">暂无项目</div>';
          return;
        }
        const frag = document.createDocumentFragment();
        projects.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
        for (const p of projects) {
          frag.appendChild(this._renderProjectCard(p));
        }
        panel.innerHTML = '';
        panel.appendChild(frag);
        this._overlaySessionPendingBadges(panel);
        this._overlayTaskProgress(panel);
      })
      .catch(err => console.error('[updateProjectsPanelLegacy] failed:', err));
  }

  async _overlaySessionPendingBadges(container) {
    try {
      const sessResp = await fetch('/api/ceo/sessions');
      const sessData = await sessResp.json();
      const pendingMap = {};
      for (const s of sessData.sessions || []) {
        // project_id format: "shortid_name_date/iter_001" — extract base
        const base = s.project_id.split('/')[0];
        if (s.has_pending) pendingMap[base] = (pendingMap[base] || 0) + (s.pending_count || 1);
      }
      // Add pending badge to matching project cards
      for (const card of container.querySelectorAll('.project-panel-card')) {
        const pid = card.dataset.projectId;
        if (pendingMap[pid]) {
          const badge = document.createElement('span');
          badge.className = 'ceo-pending-badge';
          badge.textContent = `\u25CF ${pendingMap[pid]}`;
          card.querySelector('.project-panel-name')?.prepend(badge);
        }
      }
    } catch (e) { /* session endpoint may not be available yet */ }
  }

  async _overlayTaskProgress(container) {
    try {
      const taskResp = await fetch('/api/task-queue');
      const tasks = await taskResp.json();

      for (const t of tasks) {
        if (!t.project_id) continue;
        const basePid = t.project_id.split('/')[0];
        const card = container.querySelector(`.project-panel-card[data-project-id="${basePid}"]`);
        if (!card) continue;

        const isTerminal = ['completed', 'finished', 'failed', 'cancelled'].includes(t.status);

        let progressHtml = '';

        if (!isTerminal && t.tree) {
          const childCount = t.tree.total - 1;
          if (childCount > 0) {
            const done = t.tree.terminal;
            const pct = Math.round((done / childCount) * 100);
            progressHtml += `<div class="proj-progress"><div class="proj-progress-track"><div class="proj-progress-bar" style="width:${pct}%"></div></div><span>${done}/${childCount}</span></div>`;
          }
          // Current executor
          if (t.tree.active_nodes?.length > 0) {
            const node = t.tree.active_nodes[0];
            const emp = (window.officeRenderer?.state?.employees || []).find(e => e.id === node.employee_id);
            const name = emp ? (emp.nickname || emp.name) : node.employee_id;
            progressHtml += `<div class="proj-executor">${this._escHtml(name)}</div>`;
          }
        }

        // Cancel button for active tasks
        if (!isTerminal && t.project_id) {
          progressHtml += `<button class="proj-cancel-btn" data-pid="${this._escHtml(t.project_id)}" title="Cancel">&#10005;</button>`;
        }

        // Trace button
        if (t.project_id) {
          progressHtml += `<button class="proj-trace-btn" data-pid="${this._escHtml(t.project_id)}" data-task="${this._escHtml(t.task.substring(0, 40))}" title="Trace">T</button>`;
        }

        if (progressHtml) {
          const overlay = document.createElement('div');
          overlay.className = 'proj-card-progress';
          overlay.innerHTML = progressHtml;
          card.appendChild(overlay);

          // Wire cancel
          const cancelBtn = overlay.querySelector('.proj-cancel-btn');
          if (cancelBtn) {
            cancelBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              this._cancelTask(cancelBtn.dataset.pid);
            });
          }

          // Wire trace
          const traceBtn = overlay.querySelector('.proj-trace-btn');
          if (traceBtn) {
            traceBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              this.openTraceViewer(traceBtn.dataset.pid, traceBtn.dataset.task);
            });
          }
        }
      }
    } catch (e) {
      console.debug('[_overlayTaskProgress] failed:', e);
    }
  }

  _openTaskInBoard(projectId, nodeId) {
    // Open project modal and load iteration detail directly (with task tree tab)
    const modal = document.getElementById('project-modal');
    const listEl = document.getElementById('project-list');
    const detailEl = document.getElementById('project-detail');
    const contentEl = document.getElementById('project-detail-content');
    modal.classList.remove('hidden');
    listEl.classList.add('hidden');
    detailEl.classList.remove('hidden');
    // Render directly into contentEl — no split wrapper needed
    contentEl.innerHTML = `<div id="project-iter-detail" style="width:100%;height:100%;overflow-y:auto;">
      <div style="color:var(--text-dim);font-size:6px;">Loading...</div>
    </div>`;
    this._loadIterationDetail(projectId, projectId, nodeId);
  }

  /** 右侧代码工作区收起时自动展开（点项目后能立刻看到代码）。 */
  _ensureWorkspaceOpen() {
    const panel = document.getElementById('workspace-panel');
    if (!panel || !panel.classList.contains('hidden')) return;
    const toggle = document.getElementById('workspace-toggle-btn');
    if (!toggle) return;
    toggle.classList.remove('hidden');
    toggle.click();
  }

  _openProjectDetail(projectId) {
    const modal = document.getElementById('project-modal');
    const listEl = document.getElementById('project-list');
    const detailEl = document.getElementById('project-detail');
    const contentEl = document.getElementById('project-detail-content');
    // 先开窗再请求：以前失败时直接 return，用户看到的是「点了没反应」
    modal.classList.remove('hidden');
    listEl.classList.add('hidden');
    detailEl.classList.remove('hidden');
    contentEl.innerHTML = `<div style="color:var(--text-dim);font-size:7px;padding:12px;">正在打开 ${this._escHtml(projectId)} …</div>`;

    fetch(`/api/projects/named/${encodeURIComponent(projectId)}?_t=${Date.now()}`)
      .then(r => r.json().then(data => ({ ok: r.ok, status: r.status, data })))
      .then(({ ok, status, data: proj }) => {
        if (!ok || proj.error || !proj.project_id) {
          const reason = proj.error || `HTTP ${status}`;
          this._showToast(`项目打不开：${reason}（可在弹窗里删除这条记录）`, 'error', 6000);
          this._renderBrokenProject(projectId, reason, contentEl);
          return;
        }
        this._renderProjectDetail(projectId, proj, contentEl);
      })
      .catch(err => {
        console.error('[_openProjectDetail] failed:', err);
        this._renderBrokenProject(projectId, err.message || String(err), contentEl);
      });
  }

  /** 项目数据缺失 / 目录被外部删掉时，仍然把窗口打开，并给一个能直接清理的入口。 */
  _renderBrokenProject(projectId, reason, contentEl) {
    contentEl.innerHTML = `
      <div class="proj-broken">
        <div class="proj-broken-title">这个项目打不开：数据缺失</div>
        <div class="proj-broken-row">项目 ID：<code>${this._escHtml(projectId)}</code></div>
        <div class="proj-broken-row">原因：<code>${this._escHtml(String(reason).substring(0, 300))}</code></div>
        <div class="proj-broken-hint">常见于：导入的目录被移动/删除、或早期中断留下的残缺项目。原始代码目录不会被改动。</div>
        <div class="proj-broken-actions">
          <button class="proj-danger-btn" id="proj-broken-del">&#128465; 删除这个项目记录</button>
          <button class="proj-ghost-btn" id="proj-broken-reload">刷新项目列表</button>
        </div>
      </div>`;
    contentEl.querySelector('#proj-broken-del')?.addEventListener('click', () => {
      this._deleteProject(projectId);
    });
    contentEl.querySelector('#proj-broken-reload')?.addEventListener('click', () => {
      this.updateProjectsPanel();
      this._refreshCeoProjectList?.();
      document.getElementById('project-modal')?.classList.add('hidden');
    });
  }

  _renderProjectDetail(projectId, proj, contentEl) {
    const totalCost = proj.total_cost_usd || 0;
    let headerHtml = `<div style="margin-bottom:8px;display:flex;align-items:center;gap:8px;">
      <span class="project-name-editable" data-project-id="${this._escHtml(projectId)}" title="点一下可重命名" style="color:var(--pixel-cyan);font-size:8px;cursor:pointer;border-bottom:1px dashed var(--text-dim);">${this._escHtml(proj.name || projectId)}</span>
      <span style="color:var(--text-dim);font-size:6px;">${proj.status}</span>
      ${totalCost > 0 ? `<span style="color:var(--pixel-yellow);font-size:6px;">$${totalCost.toFixed(4)}</span>` : ''}
      <button onclick="app.openTraceViewer('${this._escHtml(projectId)}','${this._escHtml(proj.name || projectId)}')" class="proj-ghost-btn" style="margin-left:auto" title="查看任务执行轨迹">TRACE</button>
      <button class="proj-ghost-btn proj-close-btn" data-project-id="${this._escHtml(projectId)}" data-project-name="${this._escHtml(proj.name || projectId)}" title="关闭工作区：代码和记录都保留，只把对话和项目入口收起来，可随时恢复">&#128274; 关闭工作区</button>
      <button class="proj-danger-btn proj-delete-btn" data-project-id="${this._escHtml(projectId)}" data-project-name="${this._escHtml(proj.name || projectId)}" title="删除项目及其全部数据（不动磁盘上的原始代码目录）">&#128465; 删除项目</button>
    </div>`;

    // Build split layout: iteration list (left) + detail (right)
    let iterListHtml = '';
    const iters = proj.iteration_details || [];
    if (iters.length === 0) {
      iterListHtml = '<div style="color:var(--text-dim);font-size:6px;">还没有迭代</div>';
    }
    for (const it of iters) {
      const statusColor = it.status === 'completed' ? 'var(--pixel-green)' : it.status === 'pending_confirmation' ? 'var(--pixel-yellow)' : 'var(--pixel-white)';
      const statusIcon = it.status === 'completed' ? '\u2705' : it.status === 'pending_confirmation' ? '\u23F3' : '\uD83D\uDD04';
      const iterCost = it.cost_usd ? ` · $${it.cost_usd.toFixed(4)}` : '';
      iterListHtml += `<div class="project-iter-card" data-iter-id="${it.iteration_id}" data-project-id="${projectId}">
        <div style="color:${statusColor};">${statusIcon} ${it.iteration_id}${iterCost}</div>
        <div style="color:var(--pixel-white);margin-top:2px;">${this._escHtml(it.task || '')}</div>
        <div style="color:var(--text-dim);margin-top:1px;">${it.created_at ? it.created_at.substring(0, 16) : ''}</div>
      </div>`;
    }
    if (proj.status === 'active') {
      iterListHtml += `<div style="margin-top:8px;"><button class="pixel-btn secondary close-project-btn" style="font-size:6px;padding:4px 8px;">关闭工作区</button></div>`;
    }

    contentEl.innerHTML = `${headerHtml}
      <div class="project-detail-split">
        <div class="project-iter-list">${iterListHtml}</div>
        <div class="project-iter-detail" id="project-iter-detail">
          <div style="color:var(--text-dim);font-size:6px;padding:12px;">选择一个迭代查看详情</div>
        </div>
      </div>`;

    // Bind 关闭工作区（迭代列表底部 + 顶部按钮）
    const closeBtn = contentEl.querySelector('.close-project-btn');
    if (closeBtn) {
      closeBtn.addEventListener('click', () => this._closeWorkspace(projectId, proj.name || projectId));
    }
    const closeHeaderBtn = contentEl.querySelector('.proj-close-btn');
    if (closeHeaderBtn) {
      closeHeaderBtn.addEventListener('click', () => {
        this._closeWorkspace(closeHeaderBtn.dataset.projectId || projectId, closeHeaderBtn.dataset.projectName || '');
      });
    }

    // Bind delete button（走 data 属性，避免名字里有引号时 inline onclick 炸掉）
    const delBtn = contentEl.querySelector('.proj-delete-btn');
    if (delBtn) {
      delBtn.addEventListener('click', () => {
        this._deleteProject(delBtn.dataset.projectId || projectId, delBtn.dataset.projectName || '');
      });
    }

    // Bind click on iteration cards
    contentEl.querySelectorAll('.project-iter-card').forEach(card => {
      card.addEventListener('click', () => {
        contentEl.querySelectorAll('.project-iter-card').forEach(c => c.classList.remove('active'));
        card.classList.add('active');
        this._loadIterationDetail(card.dataset.projectId, card.dataset.iterId);
      });
    });

    // Bind click-to-edit on project name
    const nameEl = contentEl.querySelector('.project-name-editable');
    if (nameEl) {
      nameEl.addEventListener('click', () => {
        const pid = nameEl.dataset.projectId;
        const current = nameEl.textContent;
        const input = document.createElement('input');
        input.type = 'text';
        input.value = current;
        input.style.cssText = 'font-size:8px;color:var(--pixel-cyan);background:var(--bg-dark);border:1px solid var(--pixel-cyan);padding:1px 4px;width:160px;';
        const save = () => {
          const newName = input.value.trim();
          if (newName && newName !== current) {
            fetch(`/api/projects/${encodeURIComponent(pid)}/name`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: newName }),
            }).then(r => r.json()).then(d => {
              if (d.status === 'ok') {
                nameEl.textContent = newName;
                this.loadActiveProjects();
              }
            }).catch(err => console.error('[rename project] failed:', err));
          }
          input.replaceWith(nameEl);
        };
        input.addEventListener('blur', save);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } if (e.key === 'Escape') input.replaceWith(nameEl); });
        nameEl.replaceWith(input);
        input.focus();
        input.select();
      });
    }

    // Auto-select first iteration
    if (iters.length > 0) {
      const firstCard = contentEl.querySelector('.project-iter-card');
      if (firstCard) firstCard.click();
    }
  }

  _loadIterationDetail(projectId, iterationId) {
    const panel = document.getElementById('project-iter-detail');
    if (!panel) return;
    panel.innerHTML = '<div style="color:var(--text-dim);font-size:6px;">加载中…</div>';

    // Use qualified iteration ID (projectId/iterationId) for unambiguous lookup
    const qualifiedId = (projectId && iterationId && projectId !== iterationId)
      ? `${projectId}/${iterationId}` : iterationId;
    // Encode each path segment separately so '/' is preserved for FastAPI path params
    const qualifiedPath = (projectId && iterationId && projectId !== iterationId)
      ? `${encodeURIComponent(projectId)}/${encodeURIComponent(iterationId)}`
      : encodeURIComponent(iterationId);

    // Fetch project doc + task tree in parallel
    Promise.all([
      fetch(`/api/projects/${qualifiedPath}`).then(r => r.json()),
      fetch(`/api/projects/${qualifiedPath}/tree`).then(r => r.ok ? r.json() : null).catch(() => null),
    ]).then(([doc, treeData]) => {
        if (doc.error) {
          panel.innerHTML = `<div style="color:var(--pixel-red);font-size:6px;">${doc.error}</div>`;
          return;
        }

        // Extract task result from tree root node
        let taskResult = '';
        if (treeData && treeData.root_id && treeData.nodes) {
          const rootNode = treeData.nodes.find(n => n.id === treeData.root_id);
          if (rootNode && rootNode.result) {
            taskResult = rootNode.result;
          }
        }

        // Tab bar — "Detail" + "Task Tree" fixed + dynamic plugin tabs
        const plugins = window.pluginLoader.getPlugins();
        let tabBarHtml = `<div class="project-tabs"><button class="project-tab active" data-tab="detail">Detail</button>`;
        tabBarHtml += `<button class="project-tab" data-tab="task-tree">\uD83C\uDF33 Task Tree</button>`;
        for (const p of plugins) {
          tabBarHtml += `<button class="project-tab" data-tab="plugin-${p.id}">${p.icon ? p.icon + ' ' : ''}${p.name}</button>`;
        }
        tabBarHtml += `</div>`;

        // Detail tab content
        let detailHtml = '';
        detailHtml += `<div style="color:var(--pixel-yellow);font-size:7px;margin-bottom:6px;">${this._escHtml(doc.task || '')}</div>`;
        detailHtml += `<div style="font-size:5px;color:var(--text-dim);margin-bottom:8px;">Status: ${doc.status} | Owner: ${doc.current_owner || '-'} | ID: ${this._escHtml(qualifiedId || projectId)}</div>`;

        // Acceptance criteria
        const criteria = doc.acceptance_criteria || [];
        if (criteria.length > 0) {
          detailHtml += `<div style="font-size:7px;color:var(--pixel-cyan);margin:6px 0 3px;">验收标准（${criteria.length} 条）</div>`;
          const ar = doc.acceptance_result;
          for (let i = 0; i < criteria.length; i++) {
            const icon = ar ? (ar.accepted ? '\u2705' : '\u274C') : '\u2B1C';
            detailHtml += `<div style="font-size:5px;color:var(--pixel-white);padding:1px 0;">${icon} ${i + 1}. ${this._escHtml(criteria[i])}</div>`;
          }
          if (ar) {
            const arIcon = ar.accepted ? '\u2705' : '\u274C';
            const arLabel = ar.accepted ? '通过' : '失败';
            const arNotes = ar.notes ? ` — ${this._escHtml(ar.notes)}` : '';
            detailHtml += `<div style="font-size:6px;color:${ar.accepted ? 'var(--pixel-green)' : 'var(--pixel-red)'};margin:4px 0;">${arIcon} Acceptance Result: ${arLabel}${arNotes}</div>`;
          }
          const ear = doc.ea_review_result;
          if (ear) {
            const earIcon = ear.approved ? '\u2705' : '\u274C';
            const earLabel = ear.approved ? 'Approved' : 'Rejected';
            const earNotes = ear.notes ? ` — ${this._escHtml(ear.notes)}` : '';
            detailHtml += `<div style="font-size:6px;color:${ear.approved ? 'var(--pixel-green)' : 'var(--pixel-red)'};margin:2px 0;">EA Review: ${earIcon} ${earLabel}${earNotes}</div>`;
          }
        }

        if (doc.status !== 'completed' && doc.status !== 'pending_confirmation') {
          detailHtml += `<div style="margin:8px 0;display:flex;gap:6px;">`;
          detailHtml += `<button class="pixel-btn" id="continue-iter-btn" style="font-size:6px;padding:4px 10px;">\u25B6 Continue Current Iteration</button>`;
          detailHtml += `<button class="pixel-btn" id="stop-iter-btn" style="font-size:6px;padding:4px 10px;background:var(--pixel-red);color:#000;">■ Stop All Tasks</button>`;
          detailHtml += `</div>`;
        }

        // Follow-up button (always available)
        detailHtml += `<div class="task-followup-section">
          <button class="pixel-btn" id="followup-btn" style="font-size:6px;padding:4px 10px;">+ Follow-up Task</button>
          <div id="followup-input-area" class="hidden" style="margin-top:6px;">
            <textarea id="followup-instructions" class="followup-textarea" placeholder="输入后续指令…" rows="3"></textarea>
            <label style="display:flex;align-items:center;gap:4px;margin-top:4px;font-size:6px;color:#ccc;cursor:pointer;">
              <input type="checkbox" id="followup-abandon" style="width:10px;height:10px;">
              Abandon current task &amp; redirect (stop the running loop first)
            </label>
            <div style="margin-top:4px;display:flex;gap:4px;">
              <button class="pixel-btn" id="followup-submit" style="font-size:6px;padding:3px 8px;">发送</button>
              <button class="pixel-btn secondary" id="followup-cancel" style="font-size:6px;padding:3px 8px;">取消</button>
            </div>
          </div>
        </div>`;

        const downloadUrl = `/api/projects/${qualifiedPath}/download`;
        detailHtml += `<div style="font-size:7px;color:var(--pixel-cyan);margin:6px 0 3px;display:flex;justify-content:space-between;align-items:center;">
          <span>Documents</span>
          <a href="${downloadUrl}" style="font-size:5px;color:var(--pixel-green);text-decoration:none;border:1px solid var(--border);padding:1px 6px;cursor:pointer;">下载 ZIP</a>
        </div>`;
        detailHtml += `<div class="lazy-file-tree" data-project-id="${this._escHtml(qualifiedPath)}" data-path="" style="font-size:6px;">
          <div style="color:var(--text-dim);">正在加载文件…</div>
        </div>`;

        // CEO Report (stored when project completion report is submitted)
        if (doc.ceo_report) {
          detailHtml += `<div style="font-size:7px;color:var(--pixel-cyan);margin:8px 0 3px;">📊 CEO Report</div>`;
          detailHtml += `<div class="task-result-report md-rendered" style="border-left:2px solid var(--pixel-cyan);padding-left:6px;">${this._renderMarkdown(doc.ceo_report)}</div>`;
        }

        if (taskResult) {
          detailHtml += `<div style="font-size:7px;color:var(--pixel-cyan);margin:8px 0 3px;">任务报告</div>`;
          detailHtml += `<div class="task-result-report md-rendered">${this._renderMarkdown(taskResult)}</div>`;
        } else if (doc.output) {
          detailHtml += `<div style="font-size:7px;color:var(--pixel-cyan);margin:8px 0 3px;">Output</div>`;
          detailHtml += `<div style="font-size:5px;color:var(--pixel-white);background:var(--bg-dark);padding:4px;border:1px solid var(--border);max-height:80px;overflow-y:auto;">${this._escHtml(doc.output)}</div>`;
        }

        const timeline = doc.timeline || [];
        detailHtml += `<div style="font-size:7px;color:var(--pixel-cyan);margin:8px 0 3px;">Log (${timeline.length})</div>`;
        if (timeline.length > 0) {
          detailHtml += `<div style="max-height:120px;overflow-y:auto;">`;
          for (const entry of timeline) {
            const time = (entry.time || '').substring(11, 19);
            detailHtml += `<div style="font-size:5px;line-height:1.6;border-left:2px solid var(--border);padding-left:4px;margin:1px 0;">`;
            detailHtml += `<span style="color:var(--text-dim);">[${time}]</span> `;
            detailHtml += `<span style="color:var(--pixel-green);">${entry.employee_id}</span> `;
            detailHtml += `<span style="color:var(--pixel-yellow);">${entry.action}</span>`;
            if (entry.detail) {
              detailHtml += `<div style="color:var(--pixel-white);margin-top:1px;">${this._escHtml(entry.detail)}</div>`;
            }
            detailHtml += `</div>`;
          }
          detailHtml += `</div>`;
        } else {
          detailHtml += `<div style="font-size:5px;color:var(--text-dim);">暂无日志</div>`;
        }

        const cost = doc.cost || {};
        detailHtml += `<div style="font-size:7px;color:var(--pixel-cyan);margin:8px 0 3px;">成本与预算 <span style="font-size:5px;color:var(--text-dim);">（估算）</span></div>`;
        const actual = cost.actual_cost_usd || 0;
        const budget = cost.budget_estimate_usd || 0;
        const tokens = cost.token_usage || {};
        if (actual > 0 || budget > 0) {
          let budgetLine = '';
          if (budget > 0) {
            const pct = ((actual / budget) * 100).toFixed(1);
            const pctColor = pct > 100 ? 'var(--pixel-red)' : 'var(--pixel-green)';
            budgetLine = ` / Budget: $${budget.toFixed(3)} (<span style="color:${pctColor};">${pct}%</span>)`;
          }
          detailHtml += `<div style="font-size:6px;color:var(--pixel-white);margin:2px 0;">Actual: $${actual.toFixed(4)}${budgetLine}</div>`;
          detailHtml += `<div style="font-size:5px;color:var(--text-dim);margin:2px 0;">Tokens: ${(tokens.input||0).toLocaleString()} in / ${(tokens.output||0).toLocaleString()} out</div>`;
          const breakdown = cost.breakdown || [];
          if (breakdown.length > 0) {
            detailHtml += `<table style="font-size:5px;width:100%;border-collapse:collapse;margin-top:3px;">`;
            detailHtml += `<tr style="color:var(--text-dim);"><th style="text-align:left;">Employee</th><th>Model</th><th>Tokens</th><th>Cost</th></tr>`;
            for (const b of breakdown) {
              detailHtml += `<tr><td>${b.employee_id}</td><td>${(b.model||'').split('/').pop()}</td><td>${(b.total_tokens||0).toLocaleString()}</td><td>$${(b.cost_usd||0).toFixed(4)}</td></tr>`;
            }
            detailHtml += `</table>`;
          }
        } else {
          detailHtml += `<div style="font-size:5px;color:var(--text-dim);">暂无成本数据</div>`;
        }

        // Team section
        const team = doc.team || [];
        if (team.length > 0) {
          detailHtml += `<div style="font-size:7px;color:var(--pixel-cyan);margin:8px 0 3px;">Team (${team.length})</div>`;
          detailHtml += `<div class="project-team-list">`;
          for (const m of team) {
            const empId = m.employee_id || '';
            const role = m.role || '';
            detailHtml += `<div class="project-team-member" data-emp-id="${this._escHtml(empId)}">`;
            detailHtml += `<img src="/api/employees/${empId}/avatar" class="project-team-avatar" onerror="this.style.display='none'" />`;
            detailHtml += `<div class="project-team-info">`;
            detailHtml += `<span class="project-team-name">${this._escHtml(empId)}</span>`;
            detailHtml += `<span class="project-team-role">${this._escHtml(role)}</span>`;
            detailHtml += `</div></div>`;
          }
          detailHtml += `</div>`;
        }

        // Build full panel HTML with tabs — detail + task tree + dynamic plugin containers
        let fullHtml = tabBarHtml + `<div class="project-tab-content" data-tab="detail">${detailHtml}</div>`;
        fullHtml += `<div class="project-tab-content" data-tab="task-tree" style="display:none;">
          <div class="project-tree-layout">
            <div id="board-tree-container" class="project-tree-canvas">
              <svg id="board-tree-svg"></svg>
            </div>
            <div id="board-tree-detail" class="project-tree-drawer hidden">
              <div id="tree-detail-content"></div>
            </div>
          </div>
        </div>`;
        for (const p of plugins) {
          fullHtml += `<div class="project-tab-content" data-tab="plugin-${p.id}" style="display:none;"><div style="color:var(--text-dim);font-size:6px;">Loading...</div></div>`;
        }
        panel.innerHTML = fullHtml;

        // Bind tab switching
        panel.querySelectorAll('.project-tab').forEach(tab => {
          tab.addEventListener('click', () => {
            panel.querySelectorAll('.project-tab').forEach(t => t.classList.remove('active'));
            tab.classList.add('active');
            const tabName = tab.dataset.tab;
            panel.querySelectorAll('.project-tab-content').forEach(c => {
              c.style.display = c.dataset.tab === tabName ? '' : 'none';
            });
            if (tabName === 'task-tree') {
              // Lazy-load task tree
              if (!this._treeRenderer) {
                this._treeRenderer = new TaskTreeRenderer('board-tree-container', 'board-tree-detail');
              }
              this._treeRenderer.load(qualifiedId);
              this._currentTreeProjectId = qualifiedId;
            } else if (tabName.startsWith('plugin-')) {
              const pluginId = tabName.replace('plugin-', '');
              this._viewingBoardProjectId = projectId;
              const container = panel.querySelector(`.project-tab-content[data-tab="${tabName}"]`);
              if (container) {
                window.pluginLoader.render(pluginId, projectId, container, {escHtml: this._escHtml, projectId});
              }
            } else {
              this._viewingBoardProjectId = null;
            }
          });
        });

        // Initialize lazy file trees (click to expand)
        this._initLazyFileTrees(panel);

        // Bind team member click → open employee detail
        panel.querySelectorAll('.project-team-member').forEach(el => {
          el.addEventListener('click', () => {
            const empId = el.dataset.empId;
            const emp = this.employees.find(e => e.id === empId);
            if (emp) this.openEmployeeDetail(emp);
          });
        });

        // Bind continue button
        const continueBtn = document.getElementById('continue-iter-btn');
        if (continueBtn) {
          continueBtn.addEventListener('click', () => {
            this._continueIteration(projectId, iterationId);
          });
        }

        // Bind stop button
        const stopBtn = document.getElementById('stop-iter-btn');
        if (stopBtn) {
          stopBtn.addEventListener('click', () => {
            if (!confirm('要停止本轮迭代里所有正在跑的任务吗？\n产物会保留，之后可以继续。')) return;
            stopBtn.disabled = true;
            stopBtn.textContent = '⏳ 正在停止…';
            fetch(`/api/task/${encodeURIComponent(iterationId)}/abort`, { method: 'POST' })
              .then(r => r.json())
              .then(data => {
                stopBtn.textContent = `■ 已停止（${data.cancelled || 0} 个）`;
                this._loadIterationDetail(projectId, iterationId);
              })
              .catch(err => { console.error('[stopTasks] failed:', err); stopBtn.disabled = false; stopBtn.textContent = '■ 停止全部任务'; });
          });
        }

        // Bind follow-up button
        const followupBtn = document.getElementById('followup-btn');
        const followupArea = document.getElementById('followup-input-area');
        if (followupBtn && followupArea) {
          followupBtn.addEventListener('click', () => {
            followupBtn.classList.add('hidden');
            followupArea.classList.remove('hidden');
            document.getElementById('followup-instructions')?.focus();
          });
          document.getElementById('followup-cancel')?.addEventListener('click', () => {
            followupArea.classList.add('hidden');
            followupBtn.classList.remove('hidden');
          });
          document.getElementById('followup-submit')?.addEventListener('click', () => {
            const textarea = document.getElementById('followup-instructions');
            const text = textarea?.value?.trim();
            if (!text) return;
            const abandonCurrent = document.getElementById('followup-abandon')?.checked || false;
            this._submitFollowup(iterationId, text, abandonCurrent);
          });
        }
      })
      .catch(err => {
        panel.innerHTML = `<div style="color:var(--pixel-red);font-size:6px;">加载失败：${this._escHtml(err.message)}</div>`;
      });
  }

  _continueIteration(projectId, iterationId) {
    if (!this._checkCooldown('continueIteration')) return;
    const btn = document.getElementById('continue-iter-btn');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ 提交中…'; }

    fetch('/api/projects/continue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project_id: projectId, iteration_id: iterationId }),
    })
      .then(r => r.json())
      .then(data => {
        if (data.error) {
          this.logEntry('CEO', `Continue failed: ${data.error}`, 'error');
          if (btn) { btn.disabled = false; btn.textContent = '▶ 继续当前迭代'; }
        } else {
          this.logEntry('CEO', `Continued iteration ${iterationId}, tasks routed to ${data.routed_to}`, 'ceo');
          const modal = document.getElementById('project-modal');
          if (modal) modal.classList.add('hidden');
        }
      })
      .catch(err => {
        this.logEntry('CEO', `Continue failed: ${err.message}`, 'error');
        if (btn) { btn.disabled = false; btn.textContent = '▶ 继续当前迭代'; }
      });
  }

  _submitFollowup(projectId, instructions, abandonCurrent = false) {
    if (!this._checkCooldown('submitFollowup')) return;
    const submitBtn = document.getElementById('followup-submit');
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = '⏳ 提交中…'; }

    fetch(`/api/task/${encodeURIComponent(projectId)}/followup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instructions, abandon_current: abandonCurrent }),
    })
      .then(r => r.json())
      .then(data => {
        if (data.error) {
          this.logEntry('CEO', `Follow-up task failed: ${data.error}`, 'error');
          if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Send'; }
        } else {
          this.logEntry('CEO', abandonCurrent
            ? `Abandoned current task, redirected — tasks routed to EA`
            : `Follow-up instructions added, tasks routed to EA`, 'ceo');
          const modal = document.getElementById('project-modal');
          if (modal) modal.classList.add('hidden');
        }
      })
      .catch(err => {
        this.logEntry('CEO', `Follow-up task failed: ${err.message}`, 'error');
        if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Send'; }
      });
  }

  _openProjectFile(filename, url, ext) {
    const imageExts = ['png', 'jpg', 'jpeg', 'gif', 'svg'];
    const textExts = ['txt', 'py', 'js', 'css', 'yaml', 'yml', 'json', 'csv',
                      'tsv', 'xml', 'sh', 'toml', 'cfg', 'ini', 'log', 'rst', 'tex', 'sql',
                      'r', 'rb', 'go', 'java', 'c', 'cpp', 'h', 'hpp', 'rs', 'swift', 'kt',
                      'ts', 'tsx', 'jsx'];
    const fileExt = (ext || '').toLowerCase();

    if (fileExt === 'html' || fileExt === 'htm') {
      window.open(url, '_blank', 'noopener');
      return;
    }

    if (fileExt === 'md' || fileExt === 'markdown') {
      fetch(url)
        .then(r => r.text())
        .then(text => {
          this._showFileViewer(
            filename,
            `<div style="max-height:65vh;overflow-y:auto;margin:0;padding:8px;background:var(--bg-dark);border:1px solid var(--border);"><div class="md-rendered">${this._renderMarkdown(text)}</div></div>`,
          );
        })
        .catch(err => { console.error('[viewMarkdown] failed, opening in new tab:', err); window.open(url, '_blank', 'noopener'); });
      return;
    }

    if (imageExts.includes(fileExt)) {
      // Open image in a simple overlay
      this._showFileViewer(filename, `<img src="${url}" style="max-width:100%;max-height:70vh;" />`);
    } else if (textExts.includes(fileExt)) {
      // Fetch text content and display
      fetch(url)
        .then(r => r.text())
        .then(text => {
          this._showFileViewer(filename, `<pre style="font-size:6px;color:var(--pixel-white);white-space:pre-wrap;word-break:break-all;max-height:65vh;overflow-y:auto;margin:0;padding:6px;background:var(--bg-dark);border:1px solid var(--border);">${this._escHtml(text)}</pre>`);
        })
        .catch(err => { console.error('[viewFile] failed, opening in new tab:', err); window.open(url, '_blank', 'noopener'); });
    } else if (fileExt === 'pdf') {
      window.open(url, '_blank', 'noopener');
    } else {
      // Download other files
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
    }
  }

  _showFileViewer(filename, contentHtml) {
    // Reuse or create a file viewer overlay
    let viewer = document.getElementById('file-viewer-overlay');
    if (!viewer) {
      viewer = document.createElement('div');
      viewer.id = 'file-viewer-overlay';
      viewer.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.85);z-index:9999;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:20px;';
      viewer.addEventListener('click', (e) => {
        if (e.target === viewer) viewer.style.display = 'none';
      });
      document.body.appendChild(viewer);
    }
    viewer.style.display = 'flex';
    viewer.innerHTML = `
      <div style="max-width:750px;width:100%;background:var(--bg-panel);border:1px solid var(--pixel-cyan);padding:8px;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
          <span style="color:var(--pixel-cyan);font-size:7px;">${this._escHtml(filename)}</span>
          <button id="file-viewer-close-btn" style="background:none;border:1px solid var(--border);color:var(--pixel-white);cursor:pointer;font-size:7px;padding:2px 6px;">\u2715</button>
        </div>
        ${contentHtml}
      </div>`;
    document.getElementById('file-viewer-close-btn').addEventListener('click', () => {
      viewer.style.display = 'none';
    });
  }

  // ===== 实时工作区面板 =====
  _initWorkspacePanel() {
    document.getElementById('gc-projects-btn')?.addEventListener('click', () => this._gcProjects());
    document.getElementById('ws-close-btn')?.addEventListener('click', () => {
      document.getElementById('workspace-panel').classList.add('hidden');
      document.getElementById('workspace-toggle-btn').classList.remove('hidden');
    });
    document.getElementById('workspace-toggle-btn')?.addEventListener('click', () => {
      document.getElementById('workspace-panel').classList.remove('hidden');
      document.getElementById('workspace-toggle-btn').classList.add('hidden');
      this._wsRefresh();
    });
    document.getElementById('ws-refresh-btn')?.addEventListener('click', () => this._wsRefresh(true));
    document.getElementById('ws-fullscreen-btn')?.addEventListener('click', () => {
      document.getElementById('workspace-panel').classList.toggle('ws-fullscreen');
    });
    document.getElementById('ws-open-browser-btn')?.addEventListener('click', () => {
      if (!this._wsCurrentFile) return;
      const url = this._wsFileUrl(this._wsCurrentFile);
      window.open(url, '_blank', 'noopener');
    });
    // 预览调试：框元素 / 拖动改 UI / 右键把代码送到 CEO 输入框
    document.getElementById('ws-inspect-btn')?.addEventListener('click', () => this._toggleInspect());
    document.getElementById('ws-design-btn')?.addEventListener('click', () => this._toggleDesigner());
    window.OmcInspectBridge = {
      toCeo: (payload) => { this._sendInspectPrompt(payload); },
      onState: (on) => { this._inspectOn = !!on; this._paintInspectBtn(); },
    };
    // 项目流程图
    document.getElementById('ws-flow-btn')?.addEventListener('click', () => this._openFlowModal());
    document.getElementById('flow-close-btn')?.addEventListener('click', () => {
      this._stopWatchdogLive();
      document.getElementById('flow-modal').classList.add('hidden');
    });
    document.getElementById('flow-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'flow-modal') e.target.classList.add('hidden');
    });
    document.querySelectorAll('.flow-tab').forEach(btn => {
      btn.addEventListener('click', () => {
        this._flowView = btn.dataset.view || 'tree';
        document.querySelectorAll('.flow-tab').forEach(b => {
          b.classList.toggle('flow-tab-active', b === btn);
        });
        const mode = document.getElementById('flow-runtime-mode');
        if (mode) mode.classList.toggle('hidden', this._flowView !== 'runtime');
        if (this._flowView === 'insight') { this._renderInsight(); return; }
        this._stopWatchdogLive();
        this._showInsightCanvas(false);
        this._drawFlow();
      });
    });
    document.querySelectorAll('.flow-mode-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        this._flowRuntimeMode = btn.dataset.mode || 'deps';
        document.querySelectorAll('.flow-mode-btn').forEach(b => {
          b.classList.toggle('flow-mode-active', b === btn);
        });
        this._drawFlow();
      });
    });
    document.getElementById('flow-zoom-in')?.addEventListener('click', () => this._flowZoomBy(1.25));
    document.getElementById('flow-zoom-out')?.addEventListener('click', () => this._flowZoomBy(0.8));
    document.getElementById('flow-fit')?.addEventListener('click', () => this._flowFit());
    document.getElementById('flow-refresh-btn')?.addEventListener('click', async () => {
      // 透视视图只读原文，刷新不需要重算代码图
      if (this._flowView === 'insight') { this._renderInsight(); return; }
      // 手动刷新：强制重新分析（会消耗模型 token），随后重开弹窗
      if (this._wsProjectId) await this._autoEnrichFlowGraph(this._wsProjectId, { force: true });
      this._openFlowModal();
    });

    // ===== 导入工作空间 =====
    document.getElementById('import-workspace-btn')?.addEventListener('click', () => this._openWsImport());
    document.getElementById('ws-import-close')?.addEventListener('click', () => this._closeWsImport());
    document.getElementById('ws-import-cancel')?.addEventListener('click', () => this._closeWsImport());
    document.getElementById('ws-import-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'ws-import-modal') this._closeWsImport();
    });
    document.getElementById('ws-import-browse')?.addEventListener('click', () => {
      const p = document.getElementById('ws-import-path')?.value?.trim() || this._wsImportCwd || '';
      this._wsImportBrowse(p);
    });
    document.getElementById('ws-import-up')?.addEventListener('click', () => {
      if (this._wsImportParent) this._wsImportBrowse(this._wsImportParent);
    });
    document.getElementById('ws-import-pick')?.addEventListener('click', () => {
      if (!this._wsImportCwd) return;
      const input = document.getElementById('ws-import-path');
      if (input) input.value = this._wsImportCwd;
      const nameInput = document.getElementById('ws-import-name');
      if (nameInput && !nameInput.value.trim()) {
        const parts = this._wsImportCwd.split(/[\\/]/).filter(Boolean);
        nameInput.value = parts[parts.length - 1] || '';
      }
      this._wsImportSetHint('已选择目录，点「开始导入」即可', 'ok');
    });
    document.getElementById('ws-import-confirm')?.addEventListener('click', () => this._wsImportConfirm());
    document.getElementById('ws-import-path')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this._wsImportConfirm();
    });

    // 流程图画布：无限平面平移。任意位置按住拖动都可以，滚轮以鼠标为锚点缩放。
    const canvas = document.getElementById('flow-canvas');
    if (canvas) {
      let dragging = false, moved = false, sx = 0, sy = 0, px = 0, py = 0;
      canvas.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        dragging = true; moved = false;
        sx = e.clientX; sy = e.clientY;
        px = this._flowPanX; py = this._flowPanY;
        canvas.classList.add('flow-dragging');
        e.preventDefault();
      });
      window.addEventListener('mousemove', (e) => {
        if (!dragging) return;
        const dx = e.clientX - sx, dy = e.clientY - sy;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
        this._flowPanX = px + dx;
        this._flowPanY = py + dy;
        this._applyFlowZoom();
      });
      window.addEventListener('mouseup', () => {
        if (!dragging) return;
        dragging = false;
        this._flowDidDrag = moved;
        canvas.classList.remove('flow-dragging');
        // click 事件在 mouseup 之后同步触发，之后再清除拖拽标记
        setTimeout(() => { this._flowDidDrag = false; }, 0);
      });
      canvas.addEventListener('wheel', (e) => {
        e.preventDefault();
        const rect = canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left, my = e.clientY - rect.top;
        const old = this._flowZoom;
        const next = Math.min(3, Math.max(0.3, old * (e.deltaY < 0 ? 1.12 : 0.89)));
        if (next === old) return;
        const ratio = next / old;
        this._flowPanX = mx - (mx - this._flowPanX) * ratio;
        this._flowPanY = my - (my - this._flowPanY) * ratio;
        this._flowZoom = next;
        this._applyFlowZoom();
      }, { passive: false });
    }
  }

  // ===== 导入工作空间 =====
  _closeWsImport() {
    document.getElementById('ws-import-modal')?.classList.add('hidden');
  }

  _wsImportSetHint(text, kind) {
    const el = document.getElementById('ws-import-hint');
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('is-error', kind === 'error');
    el.classList.toggle('is-ok', kind === 'ok');
  }

  _openWsImport() {
    this._wsImportCwd = '';
    this._wsImportParent = '';
    const modal = document.getElementById('ws-import-modal');
    if (!modal) return;
    modal.classList.remove('hidden');
    const pathInput = document.getElementById('ws-import-path');
    const nameInput = document.getElementById('ws-import-name');
    if (nameInput) nameInput.value = '';
    document.getElementById('ws-import-browser')?.classList.add('hidden');
    document.getElementById('ws-import-dir-list').innerHTML = '';
    this._wsImportSetHint('只读取你的代码，不改动任何源码；会在该目录写入 task_tree.yaml 和 flow_graph.json 两个流程数据文件。导入后会立即生成任务树、运行逻辑、项目架构三张图。');
    if (pathInput) {
      if (!pathInput.value.trim()) {
        try {
          const last = localStorage.getItem('omc_import_last_path');
          if (last) pathInput.value = last;
        } catch (e) { /* 忽略 */ }
      }
      pathInput.focus();
    }
    // 首次打开就展示一次目录浏览（默认从上次路径或当前目录开始）
    this._wsImportBrowse(pathInput?.value?.trim() || '');
  }

  /** 逐层浏览本地目录（后端只读接口）。 */
  async _wsImportBrowse(path) {
    const box = document.getElementById('ws-import-browser');
    const list = document.getElementById('ws-import-dir-list');
    const cwd = document.getElementById('ws-import-cwd');
    if (!box || !list) return;
    box.classList.remove('hidden');
    list.innerHTML = '<div class="ws-import-dir-empty">正在读取目录…</div>';
    try {
      const q = path ? `?path=${encodeURIComponent(path)}` : '';
      const resp = await fetch(`/api/fs/browse${q}`);
      const data = await resp.json();
      if (data.error) {
        list.innerHTML = `<div class="ws-import-dir-empty">${this._escHtml(data.error)}</div>`;
        return;
      }
      this._wsImportCwd = data.path;
      this._wsImportParent = data.parent || '';
      if (cwd) cwd.textContent = data.path;
      const dirs = data.dirs || [];
      if (!dirs.length) {
        list.innerHTML = '<div class="ws-import-dir-empty">这个目录下没有子目录，可以直接用它</div>';
      } else {
        list.innerHTML = dirs.map(d => `
          <div class="ws-import-dir-item" data-path="${this._escHtml(d.path)}">
            <span>&#128193;</span><span>${this._escHtml(d.name)}</span>
          </div>`).join('');
        list.querySelectorAll('.ws-import-dir-item').forEach(item => {
          item.addEventListener('dblclick', () => this._wsImportBrowse(item.dataset.path));
          item.addEventListener('click', () => {
            const input = document.getElementById('ws-import-path');
            if (input) input.value = item.dataset.path;
            const nameInput = document.getElementById('ws-import-name');
            if (nameInput && !nameInput.value.trim()) nameInput.value = item.dataset.path.split(/[\\/]/).filter(Boolean).pop() || '';
            list.querySelectorAll('.ws-import-dir-item').forEach(x => { x.style.background = ''; });
            item.style.background = 'rgba(255,215,0,0.18)';
          });
        });
      }
      if (data.in_c_drive) {
        this._wsImportSetHint('C 盘目录不能作为工作空间（按你的约定不往 C 盘放东西），请换到其它盘。', 'error');
      }
    } catch (e) {
      list.innerHTML = `<div class="ws-import-dir-empty">读取失败：${this._escHtml(String(e))}</div>`;
    }
  }

  async _wsImportConfirm() {
    const pathEl = document.getElementById('ws-import-path');
    const nameEl = document.getElementById('ws-import-name');
    const btn = document.getElementById('ws-import-confirm');
    const path = (pathEl?.value || '').trim();
    if (!path) {
      this._wsImportSetHint('请填写或选择一个目录路径', 'error');
      pathEl?.focus();
      return;
    }
    const oldText = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '导入中…'; }
    this._wsImportSetHint('正在导入并分析代码，请稍候…', 'ok');
    try {
      const resp = await fetch('/api/projects/import-workspace', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, name: (nameEl?.value || '').trim() }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.error) {
        this._wsImportSetHint(data.error || `导入失败（HTTP ${resp.status}）`, 'error');
        return;
      }
      try { localStorage.setItem('omc_import_last_path', data.path || path); } catch (e) { /* 忽略 */ }
      this._closeWsImport();
      this._showToast(data.message || '导入成功', 'success', 6000);
      // 刷新左侧项目列表并选中新项目
      this.updateProjectsPanel?.();
      await this._refreshCeoProjectList?.();
      if (data.project_id) {
        // CEO 会话按「项目/迭代」这个 qualified id 存；用纯项目 id 会读不到历史，
        // 左侧「项目」列表里也高亮不到刚导入的这条。
        await this._selectCeoProject(data.session_project_id || data.project_id);
        document.getElementById('workspace-toggle-btn')?.classList.remove('hidden');
        // 让左侧工作区面板直接展开，方便看到导入的代码
        const panel = document.getElementById('workspace-panel');
        if (panel?.classList.contains('hidden')) document.getElementById('workspace-toggle-btn')?.click();
        // 三张图：任务树 / 运行逻辑 / 项目架构，导入后立刻生成
        this._autoEnrichFlowGraph(data.project_id, { force: true });
      }
    } catch (e) {
      this._wsImportSetHint(`导入失败：${e}`, 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = oldText || '开始导入'; }
    }
  }

  // ===== 项目流程图：任务树 + 运行逻辑（纯 SVG，无外部依赖） =====
  /** 打开项目 / 代码更新 / 刷新页面时增量补图；后端按任务树+产物签名幂等，不重复烧 token。 */
  async _autoEnrichFlowGraph(projectId, { force = false } = {}) {
    if (!projectId || projectId === this._EA_CHAT) return;
    // 流程图接口只吃「不含斜杠」的项目 id（数据按项目目录存）。
    // CEO 控制台列表传进来的是「项目/迭代」qualified id，这里统一切回 base，
    // 否则 /api/projects/{id}/flow-graph 会 404，图永远是空的。
    const baseId = String(projectId).split('/')[0];
    const cacheKey = `omc_flow_graph_${baseId}`;
    const wsBase = String(this._wsProjectId || '').split('/')[0];
    try {
      const encoded = encodeURIComponent(baseId);
      const url = `/api/projects/${encoded}/flow-graph/enrich${force ? '?force=1' : ''}`;
      const resp = await fetch(url, { method: 'POST' });
      if (!resp.ok) return;
      const data = await resp.json();

      // 空项目（无任务节点或无代码产物）：不画图，清掉旧缓存
      if (data.reason === 'empty_tree' || data.reason === 'empty_artifacts') {
        this._flowEmptyProjects.add(baseId);
        this._flowEnriched = null;
        try { localStorage.removeItem(cacheKey); } catch (e) { /* 忽略 */ }
        if (wsBase === baseId
            && !document.getElementById('flow-modal')?.classList.contains('hidden')) {
          this._flowShowEmpty(data.message || '项目暂无代码产物，无需绘制流程图');
        }
        return;
      }

      if (data.generated && data.data) {
        this._flowEmptyProjects.delete(baseId);
        this._flowEnriched = data.data;
        try { localStorage.setItem(cacheKey, JSON.stringify(data.data)); } catch (e) { /* 配额满则跳过 */ }
        if (wsBase === baseId
            && !document.getElementById('flow-modal')?.classList.contains('hidden')) {
          this._drawFlow();
        }
      }
    } catch (e) {
      // 补全失败不影响项目打开
      console.debug('[flow-graph] 自动补全跳过:', e);
    }
  }

  /** 流程图弹窗内显示"无需绘图 / 暂无代码"的空状态。 */
  _flowShowEmpty(message) {
    const loading = document.getElementById('flow-loading');
    if (loading) loading.style.display = 'none';
    const svg = document.getElementById('flow-svg');
    if (svg) {
      svg.setAttribute('width', '100%');
      svg.setAttribute('height', '160');
      svg.innerHTML = `<text x="30" y="60" fill="#9aa6b2" font-size="15" font-family="Microsoft YaHei">${this._escHtml(message || '项目暂无代码产物，无需绘制流程图')}</text>`;
    }
    const detail = document.getElementById('flow-detail');
    if (detail) detail.innerHTML = '<div class="flow-detail-empty">空项目没有可展示的流程节点</div>';
    const legend = document.getElementById('flow-legend');
    if (legend) legend.innerHTML = '';
  }

  /**
   * 过程透视：把「员工干了什么 / 卡在哪 / 要你定什么 / 该调什么」摊开成人类可读面板。
   * 数据来自 /api/projects/{pid}/{iter}/transparency（只读，不调 LLM）。
   */
  // 把 watchdog.nodes 里 processing/holding 的节点渲染成"现在在干什么"
  _renderWatchdogLive(running) {
    const list = running || [];
    if (!list.length) {
      return '<div class="wg-live-none">当前没有正在执行的任务。任务跑起来后，这里会实时显示它读了什么、改了什么、跑了什么命令。</div>';
    }
    // 节点标题常常是整段任务描述，只留第一行，多余的在 tooltip 里看
    const shortTitle = (raw, fallback) => {
      const s = String(raw || '').replace(/\s+/g, ' ').trim();
      if (!s) return this._escHtml(fallback || '');
      return this._escHtml(s.length > 24 ? s.slice(0, 24) + '…' : s);
    };
    return list.map(n => {
      const all = (n.live || []);
      // 默认只显示最近 5 条；更早的压进 template，点「还有 N 条」再塞回去。
      // 阈值必须和 CSS 的 .wg-live-body max-height 配合，否则内容被裁掉却看不到入口。
      const KEEP = 5;
      const shown = all.slice(-KEEP);
      const hidden = all.length - shown.length;
      const row = e => `<div class="wg-live-row"><span class="wg-live-icon">${e.icon}</span><span>${this._escHtml(e.text || '')}</span></div>`;
      const items = shown.map(row).join('');
      const older = hidden > 0 ? all.slice(0, -KEEP).map(row).join('') : '';
      const full = String(n.title || n.node_id || '').replace(/\s+/g, ' ').trim();
      return `<div class="wg-live-node" data-node="${this._escHtml(n.node_id || '')}">
        <div class="wg-live-head">
          <span class="wg-pulse"></span>
          <span class="wg-live-title" title="${this._escHtml(full)}">${shortTitle(n.title, n.node_id)}</span>
          <span class="wg-live-status">${n.status === 'holding' ? '等人拍板' : '正在干'}</span>
          ${n.issue_count ? `<span class="wg-live-warn">${n.issue_count} 个过程问题</span>` : ''}
        </div>
        <div class="wg-live-body">${items || '<div class="wg-live-row wg-live-idle">已开始，还没产生动作</div>'}</div>
        ${hidden > 0 ? `<template class="wg-live-older">${older}</template><div class="wg-live-more">还有 ${hidden} 条更早的动作，点开看</div>` : ''}
      </div>`;
    }).join('');
  }

  // 自动刷新：有任务在跑时每 3 秒只重绘 .wg-live-wrap，不动其他卡片
  _startWatchdogLive(projectId, iterationId) {
    const key = `${projectId}/${iterationId}`;
    if (this._wdLiveTimer && this._wdLiveKey === key) return;
    this._stopWatchdogLive();
    this._wdLiveKey = key;

    let fails = 0;
    this._wdLiveTimer = setInterval(async () => {
      // 用户切走视图 / 关弹窗就别再请求了
      if (this._flowView !== 'insight' || !document.body.contains(document.getElementById('flow-insight'))) {
        this._stopWatchdogLive();
        return;
      }
      try {
        const url = `/api/projects/${encodeURIComponent(projectId)}/${encodeURIComponent(iterationId)}/watchdog?_t=${Date.now()}`;
        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const wd = await resp.json();
        fails = 0;
        if (this._flowView !== 'insight') return;

        const running = (wd.nodes || []).filter(n => n.status === 'processing' || n.status === 'holding');
        const wrap = document.querySelector('#flow-insight .wg-live-wrap');
        if (wrap) {
          // 记住用户已经点开过哪些任务，重绘后恢复，别让展开状态被刷新掉
          const opened = new Set([...wrap.querySelectorAll('.wg-live-node.wg-expanded')]
            .map(el => el.dataset.node).filter(Boolean));
          wrap.innerHTML = this._renderWatchdogLive(running);
          opened.forEach(id => {
            if (!id) return;
            const el = wrap.querySelector(`.wg-live-node[data-node="${id}"]`);
            if (!el) return;
            const older = el.querySelector('template.wg-live-older');
            const body = el.querySelector('.wg-live-body');
            if (older && body) body.insertAdjacentHTML('afterbegin', older.innerHTML);
            el.classList.add('wg-expanded');
            older?.remove();
            el.querySelector('.wg-live-more')?.remove();
          });
        }

        const tip = document.getElementById('wg-live-tip');
        if (tip) {
          const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
          tip.textContent = running.length
            ? `每 3 秒自动刷新 · 最后 ${stamp}`
            : '任务都跑完了，刷新面板可看完整结论';
        }
        // 全部跑完就停表
        if (!running.length) this._stopWatchdogLive();
      } catch (e) {
        fails += 1;
        const tip = document.getElementById('wg-live-tip');
        if (tip && fails >= 2) tip.textContent = `刷新失败（${fails} 次），点右上角刷新重试`;
        if (fails >= 4) this._stopWatchdogLive();
      }
    }, 3000);
  }

  _stopWatchdogLive() {
    if (this._wdLiveTimer) {
      clearInterval(this._wdLiveTimer);
      this._wdLiveTimer = null;
    }
    this._wdLiveKey = null;
  }

  async _renderInsight() {
    const box = document.getElementById('flow-insight');
    const svg = document.getElementById('flow-svg');
    const canvas = document.getElementById('flow-canvas');
    const loading = document.getElementById('flow-loading');
    const detail = document.getElementById('flow-detail');
    const legend = document.getElementById('flow-legend');
    if (!box) return;

    // 透视是 DOM 面板，不是画布：藏掉 SVG 与右侧详情栏，避免两套东西打架
    if (svg) svg.classList.add('hidden');
    if (detail) detail.classList.add('hidden');
    if (legend) legend.innerHTML = '';
    if (canvas) {
      canvas.style.cursor = 'default';
      canvas.style.overflowY = 'auto';
      canvas.style.touchAction = 'auto';
      canvas.classList.remove('flow-dragging');
    }
    box.classList.remove('hidden');
    if (loading) loading.style.display = 'none';
    box.innerHTML = '<div class="fi-loading">正在梳理这轮任务的过程…</div>';

    if (!this._wsProjectId) {
      box.innerHTML = '<div class="fi-empty">请先在左侧选择一个项目</div>';
      return;
    }
    const [projectId, iterationId] = String(this._wsProjectId).split('/');
    if (!iterationId) {
      box.innerHTML = '<div class="fi-empty">这个项目还没有迭代记录，跑过一轮之后这里就会显示过程</div>';
      return;
    }

    let data;
    try {
      const url = `/api/projects/${encodeURIComponent(projectId)}/${encodeURIComponent(iterationId)}/transparency?_t=${Date.now()}`;
      const resp = await fetch(url);
      if (!resp.ok) {
        let msg = `HTTP ${resp.status}`;
        try { const j = await resp.json(); if (j?.detail) msg = j.detail; } catch (e) { /* 非 JSON 响应 */ }
        throw new Error(msg);
      }
      data = await resp.json();
    } catch (err) {
      box.innerHTML = `<div class="fi-empty fi-err">过程数据读取失败：${this._escHtml(String(err.message || err))}</div>`;
      return;
    }

    // 用户切走标签后丢弃过期结果，避免覆盖新视图
    if (this._flowView !== 'insight') return;

    const stMap = new Map((data.nodes || []).map(n => [n.node_id, n]));
    const sig = data.signals || {};
    const blockers = sig.blockers || [];
    const decisions = sig.decisions || [];
    const actions = sig.actions || [];
    const held = data.held_nodes || [];
    const retried = data.retried_nodes || [];

    // --- 过程监护：方向 / 遗漏 / 空转 ---------------------------------------
    let wd = null;
    try {
      const wurl = `/api/projects/${encodeURIComponent(projectId)}/${encodeURIComponent(iterationId)}/watchdog?_t=${Date.now()}`;
      const wresp = await fetch(wurl);
      if (wresp.ok) wd = await wresp.json();
    } catch (e) { /* 监护失败不影响主面板 */ }
    if (this._flowView !== 'insight') return;

    const wIssues = (wd?.issues || []);
    const wHigh = wIssues.filter(i => i.severity === 'high');
    const wMedium = wIssues.filter(i => i.severity === 'medium');

    const sevCls = s => s === 'high' ? 'wg-high' : (s === 'medium' ? 'wg-med' : 'wg-low');
    const wdCard = (title, tip, list, emptyText) => {
      const body = list.length
        ? list.map(i => {
            const n = (wd.nodes || []).find(x => x.node_id === i.node_id) || {};
            return `<li class="wg-item">
              <div class="wg-item-top">
                <span class="wg-badge ${sevCls(i.severity)}">${i.severity === 'high' ? '要紧' : '留意'}</span>
                <span class="wg-item-title">${this._escHtml(i.title || '')}</span>
              </div>
              <div class="wg-item-detail">${this._escHtml(i.detail || '')}</div>
              ${i.evidence ? `<div class="wg-item-ev">证据：<code>${this._escHtml(i.evidence)}</code></div>` : ''}
              ${i.advice ? `<div class="wg-item-advice">怎么办：${this._escHtml(i.advice)}</div>` : ''}
              <div class="wg-item-meta"><a href="javascript:void 0" class="fi-jump" data-node="${this._escHtml(i.node_id || '')}">${this._escHtml(n.title || i.node_id || '')}</a></div>
            </li>`;
          }).join('')
        : `<li class="wg-item wg-empty">${emptyText}</li>`;
      return `<section class="fi-card wg-card">
        <div class="fi-card-head"><span class="fi-card-title">${title}</span><span class="fi-card-tip">${tip}</span></div>
        <ul class="wg-list">${body}</ul>
      </section>`;
    };

    // 正在执行的任务：把工具调用翻译成"它现在在干什么"
    const running = (wd?.nodes || []).filter(n => n.status === 'processing' || n.status === 'holding');
    const liveHtml = this._renderWatchdogLive(running);

    const secWatch = `<section class="fi-card wg-card wg-live-card">
      <div class="fi-card-head"><span class="fi-card-title">⚡ 正在干（实时）</span><span class="fi-card-tip" id="wg-live-tip">员工的每一步动作，边跑边看</span></div>
      <div class="wg-live-wrap">${liveHtml}</div>
    </section>`;

    // 有节点在跑就开自动刷新，没有就停掉，避免空转请求
    if (running.length) {
      this._startWatchdogLive(projectId, iterationId);
    } else {
      this._stopWatchdogLive();
    }

    // --- 顶部结论条 ---------------------------------------------------------
    // 数字口径要和下面的卡片一致，否则"12 个任务卡住了 / 卡点 10"会让人以为算错了
    const verdict = [];
    if (wHigh.length) verdict.push(`<b class="fi-v-warn">${wHigh.length} 处方向/遗漏问题</b>`);
    if (held.length) verdict.push(`<b class="fi-v-warn">${held.length} 个任务处于挂起状态</b>`);
    if (blockers.length) verdict.push(`<b class="fi-v-warn">${blockers.length} 处卡点</b>`);
    if (decisions.length) verdict.push(`<b class="fi-v-act">${decisions.length} 件事等你拍板</b>`);
    if (retried.length) verdict.push(`<b class="fi-v-warn">${retried.length} 个任务重试过</b>`);
    if (running.length) verdict.push(`<b class="fi-v-live">${running.length} 个任务正在干</b>`);
    if (!verdict.length) verdict.push('<b class="fi-v-ok">这一轮没有卡点，也没有需要你决策的事</b>');

    const head = `<div class="fi-head">
      <div class="fi-headline">${verdict.join('，')}</div>
      <div class="fi-stats">
        <span>${data.node_count || 0} 个任务</span>
        <span>花费 $${(data.total_cost_usd || 0).toFixed(4)}</span>
        <span>卡点 ${blockers.length}</span>
        <span>待决策 ${decisions.length}</span>
        <span>建议 ${actions.length}</span>
      </div>
    </div>`;

    // --- 三个信号区 ---------------------------------------------------------
    const signalCard = (title, tip, list, cls, emptyText) => {
      const items = list.length
        ? list.map(s => {
            const n = stMap.get(s.node_id) || {};
            const who = s.employee_id || n.employee_id || '';
            const tagSrc = s.source ? `<span class="fi-tag">出自${this._escHtml(s.source)}</span>` : '';
            return `<li class="fi-item">
              <div class="fi-item-text">${this._escHtml(s.text || '')}</div>
              <div class="fi-item-meta">${tagSrc}<a href="javascript:void 0" class="fi-jump" data-node="${this._escHtml(s.node_id || '')}">${this._escHtml(n.title || s.node_title || s.node_id || '')}</a>${who ? ' · ' + this._escHtml(String(who)) : ''}</div>
            </li>`;
          }).join('')
        : `<li class="fi-item fi-item-empty">${emptyText}</li>`;
      return `<section class="fi-card ${cls}">
        <div class="fi-card-head"><span class="fi-card-title">${title}</span><span class="fi-card-tip">${tip}</span></div>
        <ul class="fi-list">${items}</ul>
      </section>`;
    };

    const secBlockers = signalCard(
      '🚧 卡在哪', '这些句子是员工汇报里提到的失败、超时、被拦截', blockers, 'fi-c-blocker',
      '没有发现卡点',
    );
    const secDecisions = signalCard(
      '✋ 要你定什么', '员工在等你拍板，不定就推进不下去', decisions, 'fi-c-decision',
      '没有需要你决策的事项，可以放心让它继续跑',
    );
    const secActions = signalCard(
      '🔧 该调什么', '员工自己提的建议、可优化的阈值与流程', actions, 'fi-c-action',
      '暂时没有改进建议',
    );

    // --- 任务明细 -----------------------------------------------------------
    // 排序目标：真正需要人看的排最前。已取消的历史节点不该占住版面。
    const rank = n => {
      if (n.status === 'failed' || n.status === 'blocked') return 0;
      if (n.hold_reason) return 1;
      if (n.has_blocker || n.retry_count || n.stall_retry_count) return 2;
      if (n.status === 'cancelled') return 9;
      if (n.status === 'completed' || n.status === 'accepted' || n.status === 'finished') return 8;
      return 3;
    };
    const ordered = (data.nodes || []).slice().sort((a, b) => {
      const d = rank(a) - rank(b);
      return d !== 0 ? d : Number(b.cost_usd || 0) - Number(a.cost_usd || 0);
    });
    const rows = ordered.map(n => {
      const st = this._flowStatus(n.status);
      const flags = [];
      if (n.hold_reason) flags.push(`<span class="fi-flag fi-flag-hold">挂起：${this._escHtml(n.hold_reason)}</span>`);
      if (n.retry_count) flags.push(`<span class="fi-flag fi-flag-retry">重试 ${n.retry_count} 次</span>`);
      if (n.stall_retry_count) flags.push(`<span class="fi-flag fi-flag-retry">停滞重试 ${n.stall_retry_count} 次</span>`);
      return `<div class="fi-node" data-node="${this._escHtml(n.node_id)}">
        <div class="fi-node-top">
          <span class="fi-node-dot" style="background:${st.color}"></span>
          <span class="fi-node-title">${this._escHtml(n.title || n.node_id)}</span>
          <span class="fi-node-status" style="color:${st.color}">${this._escHtml(st.label)}</span>
          ${n.cost_usd ? `<span class="fi-node-cost">$${Number(n.cost_usd).toFixed(4)}</span>` : ''}
        </div>
        <div class="fi-node-sum">${this._escHtml(n.summary || '')}</div>
        ${flags.length ? `<div class="fi-node-flags">${flags.join('')}</div>` : ''}
      </div>`;
    }).join('');

    box.innerHTML = head
      + secWatch
      + (wIssues.length
          ? `<div class="fi-grid">`
            + wdCard('🎯 过程有问题', '方向跑偏、需求漏做、原地打转', wHigh.concat(wMedium), '没有发现过程问题')
            + `</div>`
          : '')
      + `<div class="fi-grid">${secBlockers}${secDecisions}</div>`
      + `<div class="fi-grid fi-grid-1">${secActions}</div>`
      + `<section class="fi-card fi-c-nodes">
          <div class="fi-card-head"><span class="fi-card-title">📋 这轮任务都干了什么</span><span class="fi-card-tip">卡住和未完成的排在最前，点标题看原文</span></div>
          <div class="fi-nodes">${rows || '<div class="fi-item-empty">没有任务节点</div>'}</div>
        </section>
        <div class="fi-foot">数据只读自任务树与员工汇报原文，不额外调用模型，可以随时刷新。</div>`;

    // 点节点标题 → 切回任务树视图并选中该节点，看完整原文
    box.querySelectorAll('.fi-jump, .fi-node-title').forEach(el => {
      el.addEventListener('click', () => {
        const id = el.dataset.node || el.closest('.fi-node')?.dataset.node;
        if (!id) return;
        this._flowView = 'tree';
        document.querySelectorAll('.flow-tab').forEach(b => b.classList.toggle('flow-tab-active', b.dataset.view === 'tree'));
        this._flowSelected = id;
        this._showInsightCanvas(false);
        if (this._flowData?.nodes?.length) {
          this._drawFlow();
          const n = (this._flowData.nodes || []).find(x => x.id === id);
          if (n) this._flowRenderDetail(n);
        } else {
          this._openFlowModal();
        }
      });
    });

    // 实时区「还有 N 条」→ 展开该任务的全部动作。事件委托挂在容器上，
    // 自动刷新重绘 innerHTML 后依然有效，不会叠加监听。
    const liveWrap = box.querySelector('.wg-live-wrap');
    if (liveWrap && !liveWrap.dataset.bound) {
      liveWrap.dataset.bound = '1';
      liveWrap.addEventListener('click', (e) => {
        const more = e.target.closest('.wg-live-more');
        if (!more) return;
        const node = more.closest('.wg-live-node');
        if (!node) return;
        // 把折叠的更早动作插到最前面，再放开高度
        const older = node.querySelector('template.wg-live-older');
        const body = node.querySelector('.wg-live-body');
        if (older && body) body.insertAdjacentHTML('afterbegin', older.innerHTML);
        node.classList.add('wg-expanded');
        older?.remove();
        more.remove();
      });
    }
  }

  /** 切回画布视图时恢复 SVG / 详情栏的显示状态。 */
  _showInsightCanvas(show) {
    const box = document.getElementById('flow-insight');
    const svg = document.getElementById('flow-svg');
    const detail = document.getElementById('flow-detail');
    const canvas = document.getElementById('flow-canvas');
    if (show === false) {
      this._stopWatchdogLive();
      if (box) box.classList.add('hidden');
      if (svg) svg.classList.remove('hidden');
      if (detail) detail.classList.remove('hidden');
      if (canvas) {
        canvas.style.overflowY = '';
        canvas.style.touchAction = '';
        canvas.style.cursor = 'grab';
      }
    }
  }

  async _openFlowModal() {
    if (!this._wsProjectId) {
      alert('请先在左侧选择一个项目，再查看流程图');
      return;
    }
    const modal = document.getElementById('flow-modal');
    if (!modal) return;
    modal.classList.remove('hidden');
    const label = document.getElementById('flow-project-label');
    if (label) label.textContent = String(this._wsProjectId).split('/')[0];
    const loading = document.getElementById('flow-loading');
    if (loading) loading.style.display = 'block';
    const svg = document.getElementById('flow-svg');
    if (svg) svg.innerHTML = '';
    const detail = document.getElementById('flow-detail');
    if (detail) detail.innerHTML = '<div class="flow-detail-empty">点击流程图中的节点查看详情</div>';

    const pid = this._wsProjectId;
    // 这两个接口都只接受不含斜杠的项目 id（CEO 列表传进来的是「项目/迭代」）
    const apiPid = String(pid).split('/')[0];
    const encoded = encodeURIComponent(apiPid);
    try {
      // 空项目（没有任何代码产物）→ 直接显示空状态，不拉任务树、不画图
      let fgMeta = null;
      const metaResp = await fetch(`/api/projects/${encoded}/flow-graph?_t=${Date.now()}`);
      if (metaResp.ok) {
        fgMeta = await metaResp.json();
        if (fgMeta.has_artifacts === false) {
          this._flowEmptyProjects.add(apiPid);
          this._flowShowEmpty('项目暂无代码产物，无需绘制流程图');
          return;
        }
        this._flowEmptyProjects.delete(apiPid);
      }
      const resp = await fetch(`/api/projects/${encoded}/tree?_t=${Date.now()}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      if (!data.nodes || !data.nodes.length) {
        // 没有任务节点时，架构视图仍可展示代码结构；其它视图给出提示
        if (this._flowView === 'arch') {
          this._flowData = { project_id: pid, root_id: null, nodes: [] };
          this._flowSelected = null;
          this._drawFlow();
          return;
        }
        throw new Error('该项目还没有任务节点');
      }
      this._flowData = data;
      this._flowSelected = null;

      // 读取增强数据：磁盘文件优先（代码更新后可能已重算），localStorage 只作离线兜底
      const cacheKey = `omc_flow_graph_${apiPid}`;
      if (!this._flowEnriched && fgMeta?.exists && fgMeta.data?.enriched_at) {
        this._flowEnriched = fgMeta.data;
        try { localStorage.setItem(cacheKey, JSON.stringify(fgMeta.data)); } catch (e) { /* 配额满则跳过 */ }
      }
      if (!this._flowEnriched) {
        try {
          const local = localStorage.getItem(cacheKey);
          if (local) this._flowEnriched = JSON.parse(local);
        } catch (e) { /* 忽略损坏的本地缓存 */ }
      }
      this._drawFlow();
    } catch (err) {
      if (loading) loading.style.display = 'none';
      if (svg) {
        svg.setAttribute('width', '100%');
        svg.setAttribute('height', '160');
        svg.innerHTML = `<text x="30" y="50" fill="#ff5555" font-size="14" font-family="Microsoft YaHei">加载失败：${this._escHtml(String(err))}</text>`;
      }
    }
  }

  _flowStatus(status) {
    const map = {
      pending:    { label: '待处理', color: '#f59e0b' },
      processing: { label: '执行中', color: '#5e6ad2' },
      holding:    { label: '挂起',   color: '#8b5cf6' },
      completed:  { label: '已完成', color: '#10b981' },
      accepted:   { label: '已验收', color: '#10b981' },
      finished:   { label: '已结束', color: '#10b981' },
      failed:     { label: '失败',   color: '#ef4444' },
      blocked:    { label: '阻塞',   color: '#f97316' },
      cancelled:  { label: '取消',   color: '#62666d' },
    };
    return map[status] || { label: status || '未知', color: '#6b7280' };
  }

  _flowBuildIndex() {
    const nodes = (this._flowData?.nodes || []).slice();
    const byId = new Map(nodes.map(n => [n.id, n]));
    const children = new Map();
    for (const n of nodes) {
      const p = n.parent_id;
      if (!p || !byId.has(p) || p === n.id) continue;
      if (!children.has(p)) children.set(p, []);
      children.get(p).push(n.id);
    }
    return { nodes, byId, children };
  }

  /** 任务树布局：从左到右分层，父节点纵向居中于子节点（避免宽树压成一条线）。 */
  _layoutFlowTree(idx) {
    const NODE_W = 210, NODE_H = 74, GAP_X = 46, GAP_Y = 18;
    const pos = new Map();
    let cursorY = 10, maxDepth = 0;
    const seen = new Set();
    const place = (id, depth) => {
      if (seen.has(id) || !idx.byId.has(id)) return;
      seen.add(id);
      maxDepth = Math.max(maxDepth, depth);
      const kids = (idx.children.get(id) || []).filter(k => k !== id);
      if (!kids.length) {
        pos.set(id, { x: 10 + depth * (NODE_W + GAP_X), y: cursorY });
        cursorY += NODE_H + GAP_Y;
      } else {
        kids.forEach(k => place(k, depth + 1));
        const ys = kids.map(k => (pos.get(k) || {}).y ?? cursorY);
        pos.set(id, { x: 10 + depth * (NODE_W + GAP_X), y: (Math.min(...ys) + Math.max(...ys)) / 2 });
      }
    };
    if (this._flowData.root_id) place(this._flowData.root_id, 0);
    for (const n of idx.nodes) {
      if (!pos.has(n.id)) {
        pos.set(n.id, { x: 10, y: cursorY });
        cursorY += NODE_H + GAP_Y;
      }
    }
    const edges = idx.nodes.filter(n => n.parent_id && pos.has(n.parent_id) && pos.has(n.id)).map(n => {
      const p = pos.get(n.parent_id), c = pos.get(n.id);
      const x1 = p.x + NODE_W, y1 = p.y + NODE_H / 2;
      const x2 = c.x, y2 = c.y + NODE_H / 2;
      const mx = (x1 + x2) / 2;
      return `<path class="flow-edge" d="M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}" marker-end="url(#flow-arrow)"/>`;
    }).join('');
    return {
      pos, edges, NODE_W, NODE_H,
      w: Math.max((maxDepth + 1) * (NODE_W + GAP_X), 600) + 20,
      h: Math.max(cursorY, 300) + 10,
    };
  }

  /** 运行逻辑布局：依赖深度从左到右分层，同层按创建时间从上到下。 */
  _layoutFlowRuntime(idx) {
    const NODE_W = 210, NODE_H = 74, GAP_X = 46, GAP_Y = 18;
    const depthCache = new Map();
    const depth = (id, stack) => {
      if (depthCache.has(id)) return depthCache.get(id);
      const seen = stack || new Set();
      if (seen.has(id)) return 0;
      seen.add(id);
      const n = idx.byId.get(id);
      let d = 0;
      for (const dep of (n?.depends_on || [])) {
        if (idx.byId.has(dep)) d = Math.max(d, depth(dep, seen) + 1);
      }
      seen.delete(id);
      depthCache.set(id, d);
      return d;
    };
    idx.nodes.forEach(n => depth(n.id, null));

    const groups = new Map();
    for (const n of idx.nodes) {
      const d = depthCache.get(n.id) || 0;
      if (!groups.has(d)) groups.set(d, []);
      groups.get(d).push(n);
    }
    const pos = new Map();
    let maxCount = 1;
    for (const [d, arr] of groups) {
      arr.sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
      arr.forEach((n, i) => pos.set(n.id, { x: 10 + d * (NODE_W + GAP_X), y: 10 + i * (NODE_H + GAP_Y) }));
      maxCount = Math.max(maxCount, arr.length);
    }
    const edges = [];
    for (const n of idx.nodes) {
      for (const dep of (n.depends_on || [])) {
        if (!pos.has(dep) || !pos.has(n.id)) continue;
        const a = pos.get(dep), b = pos.get(n.id);
        const x1 = a.x + NODE_W, y1 = a.y + NODE_H / 2;
        const x2 = b.x, y2 = b.y + NODE_H / 2;
        const mx = (x1 + x2) / 2;
        edges.push(`<path class="flow-edge flow-edge-dep" d="M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}" marker-end="url(#flow-arrow-dep)"/>`);
      }
    }
    return {
      pos, edges: edges.join(''), NODE_W, NODE_H,
      w: Math.max(groups.size * (NODE_W + GAP_X), 600) + 20,
      h: Math.max(maxCount * (NODE_H + GAP_Y), 300) + 10,
    };
  }

  _drawFlow() {
    // 透视视图是 DOM 面板，画布与图例都该让位；异步加载回来时不要把它覆盖掉
    if (this._flowView === 'insight') return;
    const svg = document.getElementById('flow-svg');
    if (!svg || !this._flowData) return;
    // 清掉空状态时写死的高度，恢复 100% 无限画布
    svg.removeAttribute('width');
    svg.removeAttribute('height');
    const loading = document.getElementById('flow-loading');
    if (loading) loading.style.display = 'none';

    // 架构视图：单独渲染代码文件及调用关系
    if (this._flowView === 'arch') {
      this._drawFlowArch(svg);
      return;
    }
    // 运行逻辑 → 代码调用图：主函数调用链 + agent 智能匹配
    if (this._flowView === 'runtime' && this._flowRuntimeMode === 'calls') {
      this._drawFlowCalls(svg);
      return;
    }

    const idx = this._flowBuildIndex();
    const layout = this._flowView === 'runtime'
      ? this._layoutFlowRuntime(idx)
      : this._layoutFlowTree(idx);
    this._flowLayout = layout;
    const { pos, edges, NODE_W, NODE_H, w, h } = layout;

    const cards = idx.nodes.map(n => {
      const p = pos.get(n.id);
      if (!p) return '';
      const st = this._flowStatus(n.status);
      const emp = n.employee_info?.nickname || n.employee_info?.name || n.employee_id || '未分配';
      const enrichedNode = (this._flowEnriched?.nodes || {})[n.id] || {};
      const rawTitle = enrichedNode.title || n.title || String(n.description || '').replace(/\s+/g, ' ').slice(0, 22) || n.id || '';
      const title = String(rawTitle).slice(0, 22);
      const sub = enrichedNode.summary
        ? String(enrichedNode.summary).slice(0, 24)
        : `${st.label} · ${emp}`;
      const phase = enrichedNode.phase ? `[${enrichedNode.phase}] ` : '';
      const sub2 = `${phase}${st.label} · ${String(n.id || '').slice(0, 16)}`;
      return `<g class="flow-node" data-id="${this._escHtml(n.id)}" transform="translate(${p.x},${p.y})">`
        + `<rect class="flow-card" width="${NODE_W}" height="${NODE_H}" rx="4"/>`
        + `<rect class="flow-bar" x="0" y="0" width="5" height="${NODE_H}" rx="2" fill="${st.color}"/>`
        + `<text class="flow-title" x="14" y="25">${this._escHtml(title)}</text>`
        + `<text class="flow-sub" x="14" y="45">${this._escHtml(sub)}</text>`
        + `<text class="flow-sub" x="14" y="63">${this._escHtml(sub2)}</text>`
        + `</g>`;
    }).join('');

    // 不设 viewBox：SVG 坐标 1:1 对应像素，平移/缩放完全由 flow-root 的 transform 控制
    svg.innerHTML = `<defs>`
      + `<marker id="flow-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#a0a0b0"/></marker>`
      + `<marker id="flow-arrow-dep" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#ffd700"/></marker>`
      + `</defs><g id="flow-root">${edges}${cards}</g>`;

    svg.querySelectorAll('.flow-node').forEach(el => {
      el.addEventListener('click', () => {
        if (this._flowDidDrag) return;  // 拖动平移后不要误触节点详情
        this._flowSelected = el.dataset.id;
        this._flowRenderDetail(idx.byId.get(el.dataset.id));
      });
    });

    const legendEl = document.getElementById('flow-legend');
    if (legendEl) {
      const items = [['待处理', '#f59e0b'], ['执行中', '#5e6ad2'], ['已完成', '#10b981'], ['失败', '#ef4444'], ['阻塞', '#f97316']];
      const logicNote = this._flowEnriched?.logic_summary
        ? `<span class="lg-item lg-logic">🧠 运行逻辑：${this._escHtml(this._flowEnriched.logic_summary)}</span>`
        : '';
      legendEl.innerHTML = logicNote
        + items.map(([t, c]) => `<span class="lg-item"><span class="lg-dot" style="background:${c}"></span>${t}</span>`).join('')
        + (this._flowView === 'runtime'
          ? '<span class="lg-item"><span class="lg-dot" style="background:#ffd700"></span>金色虚线 = 前置依赖</span>'
          : '<span class="lg-item">连线 = 父子任务关系</span>');
    }

    this._flowZoom = 1;
    this._flowFit();
  }

  /** 项目架构视图：每个代码文件是什么、干什么，以及文件之间的调用/依赖。 */
  _drawFlowArch(svg) {
    const arch = this._flowEnriched?.architecture || {};
    const files = (arch.files && typeof arch.files === 'object') ? arch.files : {};
    const entries = Object.entries(files);
    if (!entries.length) {
      this._flowLayout = { w: 700, h: 160 };
      svg.innerHTML = `<text x="30" y="60" fill="#9aa6b2" font-size="15" font-family="Microsoft YaHei">项目架构尚未生成，点右上角刷新按钮重新分析</text>`;
      this._flowZoom = 1;
      this._flowFit();
      return;
    }

    // 按层次分列，层内文件竖排
    const groups = Array.isArray(arch.groups) && arch.groups.length
      ? arch.groups.map(String).slice(0, 8)
      : [...new Set(entries.map(([, f]) => f?.group || '其它'))];
    entries.forEach(([, f]) => {
      const g = f?.group || '其它';
      if (!groups.includes(g)) groups.push(g);
    });

    const NODE_W = 240, NODE_H = 68, GAP_X = 70, GAP_Y = 16, HEADER_H = 42;
    const pos = new Map();
    let colX = 16, maxRows = 0;
    const headers = [];
    groups.forEach(g => {
      const items = entries.filter(([, f]) => (f?.group || '其它') === g);
      if (!items.length) return;
      headers.push(`<text class="arch-group" x="${colX}" y="26">${this._escHtml(g)}（${items.length}）</text>`);
      items.forEach(([path], i) => pos.set(path, { x: colX, y: HEADER_H + i * (NODE_H + GAP_Y) }));
      maxRows = Math.max(maxRows, items.length);
      colX += NODE_W + GAP_X;
    });

    const cards = entries.map(([path, f]) => {
      const p = pos.get(path);
      if (!p) return '';
      const name = String(path).split('/').pop() || String(path);
      return `<g class="flow-node arch-node" data-path="${this._escHtml(path)}" transform="translate(${p.x},${p.y})">`
        + `<rect class="flow-card" width="${NODE_W}" height="${NODE_H}" rx="4"/>`
        + `<rect class="flow-bar" x="0" y="0" width="5" height="${NODE_H}" rx="2" fill="#38bdf8"/>`
        + `<text class="flow-title" x="14" y="24">${this._escHtml(String(f?.role || name).slice(0, 20))}</text>`
        + `<text class="flow-sub" x="14" y="44">${this._escHtml(name.slice(0, 34))}</text>`
        + `<text class="flow-sub" x="14" y="61">${this._escHtml(String(f?.detail || '').slice(0, 32))}</text>`
        + `</g>`;
    }).join('');

    const resolveKey = (key) => {
      const k = String(key || '');
      if (pos.has(k)) return k;
      const base = k.split('/').pop();
      return [...pos.keys()].find(x => x.split('/').pop() === base) || null;
    };
    const edges = (Array.isArray(arch.relations) ? arch.relations : []).map(r => {
      const from = resolveKey(r?.from), to = resolveKey(r?.to);
      const a = pos.get(from), b = pos.get(to);
      if (!a || !b || a.x === b.x) return '';
      const x1 = a.x + NODE_W, y1 = a.y + NODE_H / 2;
      const x2 = b.x, y2 = b.y + NODE_H / 2;
      const mx = (x1 + x2) / 2;
      const line = `<path class="flow-edge flow-edge-dep" d="M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}" marker-end="url(#flow-arrow-dep)"/>`;
      const label = r?.label
        ? `<text class="arch-edge-label" x="${mx}" y="${(y1 + y2) / 2 - 5}">${this._escHtml(String(r.label).slice(0, 16))}</text>`
        : '';
      return line + label;
    }).join('');

    const w = colX + 16, h = HEADER_H + maxRows * (NODE_H + GAP_Y) + 24;
    this._flowLayout = { w, h };
    svg.innerHTML = `<defs>`
      + `<marker id="flow-arrow-dep" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#ffd700"/></marker>`
      + `</defs><g id="flow-root">${headers.join('')}${edges}${cards}</g>`;

    svg.querySelectorAll('.arch-node').forEach(el => {
      el.addEventListener('click', () => {
        if (this._flowDidDrag) return;
        const path = el.dataset.path;
        this._flowRenderArchDetail(path, files[path] || {});
      });
    });

    const legendEl = document.getElementById('flow-legend');
    if (legendEl) {
      legendEl.innerHTML = (arch.summary
        ? `<span class="lg-item lg-logic">🏗 架构：${this._escHtml(String(arch.summary))}</span>` : '')
        + '<span class="lg-item">从左到右 = 架构分层</span>'
        + '<span class="lg-item"><span class="lg-dot" style="background:#ffd700"></span>金色虚线 = 调用/依赖</span>';
    }
    this._flowZoom = 1;
    this._flowFit();
  }

  _flowRenderArchDetail(path, f) {
    const el = document.getElementById('flow-detail');
    if (!el) return;
    const row = (label, value) => `<div class="fd-row"><span class="fd-label">${label}：</span><span class="fd-value">${this._escHtml(String(value ?? ''))}</span></div>`;
    el.innerHTML = `<h4>${this._escHtml(String(f?.role || path || '文件').slice(0, 40))}</h4>`
      + row('文件路径', path)
      + row('所属层次', f?.group || '其它')
      + '<div class="fd-row"><span class="fd-label">职责说明：</span></div>'
      + `<div class="fd-text">${this._escHtml(String(f?.detail || '暂无说明'))}</div>`;
  }

  /** 代码调用图：入口函数 → 层层调用，标出 Agent 框架智能匹配到的函数。 */
  _drawFlowCalls(svg) {
    const cg = this._flowEnriched?.call_graph || {};
    const fns = (cg.functions && typeof cg.functions === 'object') ? cg.functions : {};
    const ids = Object.keys(fns);
    if (!ids.length) {
      this._flowLayout = { w: 700, h: 160 };
      svg.innerHTML = `<text x="30" y="60" fill="#9aa6b2" font-size="15" font-family="Microsoft YaHei">代码调用图尚未生成，点右上角刷新按钮重新分析</text>`;
      this._flowZoom = 1;
      this._flowFit();
      return;
    }

    const calls = Array.isArray(cg.calls) ? cg.calls : [];
    const agentByFn = {};
    (Array.isArray(cg.agent_matches) ? cg.agent_matches : []).forEach(a => {
      if (a?.function) (agentByFn[a.function] ||= []).push(a);
    });

    // 调用深度分层（限制轮数防止环导致死循环）
    const depth = Object.fromEntries(ids.map(id => [id, 0]));
    for (let pass = 0; pass < 4; pass++) {
      calls.forEach(c => {
        if (depth[c.to] !== undefined && depth[c.from] !== undefined) {
          depth[c.to] = Math.max(depth[c.to], Math.min(4, depth[c.from] + 1));
        }
      });
    }
    const levels = new Map();
    ids.forEach(id => {
      const d = Math.min(4, depth[id]);
      if (!levels.has(d)) levels.set(d, []);
      levels.get(d).push(id);
    });
    const sortedLevels = [...levels.keys()].sort((a, b) => a - b);

    const NODE_W = 230, NODE_H = 68, GAP_X = 80, GAP_Y = 14, HEADER_H = 38;
    const pos = new Map();
    let colX = 16, maxRows = 0;
    const headers = [];
    sortedLevels.forEach(d => {
      const items = levels.get(d);
      headers.push(`<text class="arch-group" x="${colX}" y="24">第 ${d} 层调用${d === 0 ? '（入口）' : ''}</text>`);
      items.forEach((id, i) => pos.set(id, { x: colX, y: HEADER_H + i * (NODE_H + GAP_Y) }));
      maxRows = Math.max(maxRows, items.length);
      colX += NODE_W + GAP_X;
    });

    const cards = ids.map(id => {
      const p = pos.get(id);
      if (!p) return '';
      const f = fns[id] || {};
      const matched = (agentByFn[id] || []).length > 0 || !!f.matched_by_agent;
      const kind = f.kind === 'entry' ? '入口' : f.kind === 'agent_tool' ? 'Agent工具' : '函数';
      const name = (matched ? '◆ ' : '') + String(f.name || id);
      const fileBase = String(f.file || '').split('/').pop().slice(0, 26);
      return `<g class="flow-node arch-node" data-fn="${this._escHtml(id)}" transform="translate(${p.x},${p.y})">`
        + `<rect class="flow-card" width="${NODE_W}" height="${NODE_H}" rx="4"/>`
        + `<rect class="flow-bar" x="0" y="0" width="5" height="${NODE_H}" rx="2" fill="${matched ? '#c084fc' : '#5e6ad2'}"/>`
        + `<text class="flow-title" x="14" y="24">${this._escHtml(name.slice(0, 24))}</text>`
        + `<text class="flow-sub" x="14" y="44">${this._escHtml(kind + ' · ' + fileBase)}</text>`
        + `<text class="flow-sub" x="14" y="61">${this._escHtml(String(f.detail || '').slice(0, 32))}</text>`
        + `</g>`;
    }).join('');

    const edges = calls.map(c => {
      const a = pos.get(c.from), b = pos.get(c.to);
      if (!a || !b || a.x === b.x) return '';
      const x1 = a.x + NODE_W, y1 = a.y + NODE_H / 2;
      const x2 = b.x, y2 = b.y + NODE_H / 2;
      const mx = (x1 + x2) / 2;
      const line = `<path class="flow-edge flow-edge-dep" d="M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}" marker-end="url(#flow-arrow-dep)"/>`;
      const label = c.label
        ? `<text class="arch-edge-label" x="${mx}" y="${(y1 + y2) / 2 - 5}">${this._escHtml(String(c.label).slice(0, 16))}</text>`
        : '';
      return line + label;
    }).join('');

    const w = colX + 16, h = HEADER_H + maxRows * (NODE_H + GAP_Y) + 24;
    this._flowLayout = { w, h };
    svg.innerHTML = `<defs>`
      + `<marker id="flow-arrow-dep" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#ffd700"/></marker>`
      + `</defs><g id="flow-root">${headers.join('')}${edges}${cards}</g>`;

    svg.querySelectorAll('.arch-node').forEach(el => {
      el.addEventListener('click', () => {
        if (this._flowDidDrag) return;
        const id = el.dataset.fn;
        this._flowRenderCallDetail(id, fns[id] || {}, agentByFn[id] || []);
      });
    });

    const legendEl = document.getElementById('flow-legend');
    if (legendEl) {
      legendEl.innerHTML = (cg.summary
        ? `<span class="lg-item lg-logic">🔗 调用链：${this._escHtml(String(cg.summary))}</span>` : '')
        + '<span class="lg-item">从左到右 = 调用层级，第 0 层为入口</span>'
        + '<span class="lg-item"><span class="lg-dot" style="background:#ffd700"></span>金色箭头 = 函数调用</span>'
        + '<span class="lg-item"><span class="lg-dot" style="background:#c084fc"></span>紫色 ◆ = Agent 智能匹配</span>';
    }
    this._flowZoom = 1;
    this._flowFit();
  }

  _flowRenderCallDetail(id, f, matches) {
    const el = document.getElementById('flow-detail');
    if (!el) return;
    const row = (label, value) => `<div class="fd-row"><span class="fd-label">${label}：</span><span class="fd-value">${this._escHtml(String(value ?? ''))}</span></div>`;
    const kind = f.kind === 'entry' ? '入口函数' : f.kind === 'agent_tool' ? 'Agent 工具' : '普通函数';
    el.innerHTML = `<h4>${this._escHtml(String(f.name || id))}</h4>`
      + row('函数 ID', id) + row('类型', kind) + row('所在文件', f.file || '—')
      + '<div class="fd-row"><span class="fd-label">作用：</span></div>'
      + `<div class="fd-text">${this._escHtml(String(f.detail || '暂无说明'))}</div>`
      + (matches.length
        ? '<div class="fd-row" style="margin-top:10px;"><span class="fd-label">Agent 智能匹配：</span></div>'
          + matches.map(a => `<div class="fd-text"><b>${this._escHtml(String(a.agent || 'Agent'))}</b>：${this._escHtml(String(a.reason || ''))}</div>`).join('')
        : '');
  }

  _flowRenderDetail(n) {
    const el = document.getElementById('flow-detail');
    if (!el || !n) return;
    const st = this._flowStatus(n.status);
    const emp = n.employee_info?.nickname || n.employee_info?.name || n.employee_id || '未分配';
    const row = (label, value) => `<div class="fd-row"><span class="fd-label">${label}：</span><span class="fd-value">${this._escHtml(String(value ?? ''))}</span></div>`;
    const rawTitle = n.title || String(n.description || '').replace(/\s+/g, ' ').slice(0, 40) || n.id || '';
    el.innerHTML = `<h4>${this._escHtml(rawTitle)}</h4>`
      + row('状态', st.label)
      + row('负责人', emp)
      + row('节点类型', n.node_type || '')
      + row('节点 ID', n.id)
      + row('子节点', (n.children_ids || []).length)
      + row('前置依赖', (n.depends_on || []).join('、') || '无')
      + row('创建时间', n.created_at || '—')
      + row('完成时间', n.completed_at || '—')
      + `<div class="fd-row"><span class="fd-label">任务描述：</span></div>`
      + `<div class="fd-text">${this._escHtml(n.description || n.description_preview || '无')}</div>`
      + (n.result ? `<div class="fd-row" style="margin-top:10px;"><span class="fd-label">执行结果：</span></div><div class="fd-text">${this._escHtml(n.result)}</div>` : '');
  }

  _flowZoomBy(factor) {
    // 以画布中心为锚点缩放，避免图被推到视口外
    const canvas = document.getElementById('flow-canvas');
    const cx = canvas ? canvas.clientWidth / 2 : 0;
    const cy = canvas ? canvas.clientHeight / 2 : 0;
    const old = this._flowZoom;
    const next = Math.min(3, Math.max(0.3, old * factor));
    if (next === old) return;
    const ratio = next / old;
    this._flowPanX = cx - (cx - this._flowPanX) * ratio;
    this._flowPanY = cy - (cy - this._flowPanY) * ratio;
    this._flowZoom = next;
    this._applyFlowZoom();
  }

  _flowFit() {
    const canvas = document.getElementById('flow-canvas');
    if (!canvas || !this._flowLayout) return;
    // 按宽度适配，最小 0.65 保证文字可读；内容靠视口居中，之后可任意拖动
    const zx = Math.max(1, canvas.clientWidth - 40) / this._flowLayout.w;
    this._flowZoom = Math.min(1.5, Math.max(0.65, zx));
    const usedW = this._flowLayout.w * this._flowZoom;
    const usedH = this._flowLayout.h * this._flowZoom;
    this._flowPanX = usedW < canvas.clientWidth ? (canvas.clientWidth - usedW) / 2 : 20;
    this._flowPanY = usedH < canvas.clientHeight ? (canvas.clientHeight - usedH) / 2 : 24;
    this._applyFlowZoom();
  }

  _applyFlowZoom() {
    const g = document.getElementById('flow-root');
    if (g) {
      g.setAttribute(
        'transform',
        `translate(${Math.round(this._flowPanX)} ${Math.round(this._flowPanY)}) scale(${this._flowZoom})`
      );
    }
    const label = document.getElementById('flow-zoom-label');
    if (label) label.textContent = `${Math.round(this._flowZoom * 100)}%`;
  }

  /** 把工具事件里的工作区相关文件记入"最近读写"，并在写完后刷新产物。 */
  _wsOnAgentLog(p) {
    const log = p?.log;
    if (!log || (log.type !== 'tool_call' && log.type !== 'tool_result')) return;

    // 项目归属：跟随当前对话项目，或事件自带项目
    const eventPid = p.project_id || '';
    if (eventPid && eventPid !== this._EA_CHAT) {
      const eventBase = eventPid.split('/')[0];
      const curBase = (this._currentCeoProject || '').split('/')[0];
      if (!this._wsProjectId || curBase === eventBase || this._currentCeoProject === eventPid) {
        this._wsProjectId = eventPid;
      }
    } else if (!this._wsProjectId && this._currentCeoProject && this._currentCeoProject !== this._EA_CHAT) {
      this._wsProjectId = this._currentCeoProject;
    }
    if (!this._wsProjectId || this._wsProjectId === this._EA_CHAT) return;

    const content = log.content;
    if (typeof content !== 'object' || !content) return;
    const toolName = (content.tool_name || '').toLowerCase();
    const args = content.tool_args;
    if (!args || typeof args !== 'object') return;
    let raw = args.file_path || args.path || args.file || args.filename;
    if (typeof raw !== 'string') return;

    // 只跟踪项目工作区内的文件，排除员工私人 workspace
    const rel = this._wsRelPath(raw);
    if (!rel) return;
    const isRead = toolName.includes('read');
    const isWrite = /write|edit|create|patch|save/.test(toolName);
    if (!isRead && !isWrite) return;

    this._wsRecent = this._wsRecent.filter(x => x.path !== rel);
    this._wsRecent.unshift({ path: rel, op: isWrite ? '写' : '读', tool: toolName, by: p.employee_id || '' });
    if (this._wsRecent.length > 20) this._wsRecent.length = 20;
    this._wsRenderRecent();

    if (isWrite) {
      // 写完立刻自动打开预览（无需手动点）
      this._wsPreview(rel);
      clearTimeout(this._wsRefreshTimer);
      this._wsRefreshTimer = setTimeout(() => this._wsRefresh(), 700);
      // 代码更新 → 增量补图（后端按产物签名判断，内容没变不烧 token）
      const pid = this._wsProjectId;
      clearTimeout(this._flowEnrichTimer);
      this._flowEnrichTimer = setTimeout(() => this._autoEnrichFlowGraph(pid), 2500);
    }
  }

  /** 把工具调用里的路径转换成项目内相对路径，非项目文件返回空。 */
  _wsRelPath(raw) {
    let p = String(raw).replace(/\\/g, '/');
    if (p.startsWith('workspace/')) return '';  // 员工私人目录
    const base = (this._wsProjectDir || '').replace(/\\/g, '/').replace(/\/$/, '');
    if (base && p.toLowerCase().startsWith(base.toLowerCase() + '/')) {
      return p.slice(base.length + 1);
    }
    // 兜底：项目目录尚未加载时，从绝对路径里截取 iterations/iter_NNN/ 之后的部分
    const iterMatch = p.match(/\/iterations\/iter_\d+\/(.+)$/i);
    if (iterMatch) return iterMatch[1];
    // 其它绝对路径不属于当前项目，忽略
    if (/^[A-Za-z]:/.test(p) || p.startsWith('/')) return '';
    // 相对项目根的路径，如 "index.html" 或 "dist/app.js"
    if (p.includes('/') || p.includes('.')) return p.replace(/^\.\//, '');
    return '';
  }

  _wsFileUrl(relPath) {
    const pid = this._wsProjectId || '';
    const encodedPid = pid.split('/').map(encodeURIComponent).join('/');
    return `/api/projects/${encodedPid}/files/${encodeURIComponent(relPath)}`;
  }

  async _wsRefresh(force = false) {
    // 回退：面板还没跟随时，用 CEO 控制台当前选中的项目
    if (!this._wsProjectId || this._wsProjectId === this._EA_CHAT) {
      const cur = this._currentCeoProject;
      if (cur && cur !== this._EA_CHAT) {
        this._wsProjectId = cur;
        this._wsProjectDir = '';
      }
    }
    if (!this._wsProjectId || this._wsProjectId === this._EA_CHAT) {
      const label = document.getElementById('ws-project-label');
      if (label) label.textContent = '未选中项目（在 CEO 控制台点一个项目）';
      const tree = document.getElementById('ws-tree');
      if (tree) tree.innerHTML = '<div class="ws-tree-empty">选中项目后显示产物</div>';
      this._setDesignBtn(false);
      return;
    }
    this._setDesignBtn(true);
    try {
      const encodedPid = this._wsProjectId.split('/').map(encodeURIComponent).join('/');
      const resp = await fetch(`/api/projects/${encodedPid}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      if (data.error) throw new Error(data.error);
      this._wsProjectDir = data.project_dir || '';
      this._wsFiles = Array.isArray(data.files) ? data.files : [];
      const label = document.getElementById('ws-project-label');
      if (label) label.textContent = this._wsProjectId;
      const count = document.getElementById('ws-file-count');
      if (count) count.textContent = `(${this._wsFiles.length})`;
      this._wsRenderTree();
    } catch (err) {
      const label = document.getElementById('ws-project-label');
      if (label) label.textContent = `加载失败：${err.message}`;
    }
  }

  _wsRenderRecent() {
    const el = document.getElementById('ws-recent');
    if (!el) return;
    if (!this._wsRecent.length) {
      el.innerHTML = '<div class="ws-recent-empty">暂无读写记录</div>';
      return;
    }
    el.innerHTML = this._wsRecent.slice(0, 8).map(x => {
      const name = x.path.split('/').pop();
      return `<div class="ws-recent-item" data-path="${this._escHtml(x.path)}" title="${this._escHtml(x.path)}">`
        + `<span class="ws-op">${x.op === '写' ? '✎' : '⧉'}</span>`
        + `<span class="ws-file">${this._escHtml(name)}</span></div>`;
    }).join('');
    el.querySelectorAll('.ws-recent-item').forEach(item => {
      item.addEventListener('click', () => this._wsPreview(item.dataset.path));
    });
  }

  _wsRenderTree() {
    const el = document.getElementById('ws-tree');
    if (!el) return;
    if (!this._wsFiles.length) {
      el.innerHTML = '<div class="ws-tree-empty">该项目暂无产物文件</div>';
      return;
    }
    const root = {};
    for (const f of this._wsFiles) {
      const parts = f.split('/');
      let node = root;
      for (const d of parts.slice(0, -1)) { node[d] = node[d] || {}; node = node[d]; }
      node.__files = node.__files || [];
      node.__files.push(parts[parts.length - 1]);
    }
    el.innerHTML = this._wsBuildTree(root, '');
    el.querySelectorAll('.ws-tree-dir').forEach(dir => {
      dir.addEventListener('click', () => {
        const kids = dir.nextElementSibling;
        if (kids) kids.classList.toggle('hidden');
      });
    });
    el.querySelectorAll('.ws-tree-file').forEach(file => {
      file.addEventListener('click', () => this._wsPreview(file.dataset.path));
    });
  }

  _wsBuildTree(node, prefix) {
    let html = '';
    for (const [key, val] of Object.entries(node)) {
      if (key === '__files') continue;
      const path = prefix ? `${prefix}/${key}` : key;
      html += `<div class="ws-tree-dir" title="${this._escHtml(path)}">▾ ${this._escHtml(key)}/</div>`;
      html += `<div class="ws-tree-dir-children">${this._wsBuildTree(val, path)}</div>`;
    }
    for (const name of (node.__files || []).sort()) {
      const path = prefix ? `${prefix}/${name}` : name;
      const active = path === this._wsCurrentFile ? ' ws-active' : '';
      const icon = /\.(html?|svg|png|jpe?g|gif|pdf)$/i.test(name) ? '▣' : '▤';
      html += `<button class="ws-tree-file${active}" data-path="${this._escHtml(path)}" title="${this._escHtml(path)}">${icon} ${this._escHtml(name)}</button>`;
    }
    return html;
  }

  /** 在右侧面板内预览文件：HTML 直接 iframe 渲染效果。 */
  async _wsPreview(relPath) {
    this._wsCurrentFile = relPath;
    const nameEl = document.getElementById('ws-preview-name');
    if (nameEl) nameEl.textContent = relPath;
    const contentEl = document.getElementById('ws-preview-content');
    if (!contentEl) return;
    // 从设计器切回文件预览：先收掉设计器（它在卸载前会自己保存）
    if (window.OmcDesigner && window.OmcDesigner.isOpen()) {
      window.OmcDesigner.unmount();
      this._designOn = false;
      this._paintDesignBtn();
    }
    document.getElementById('workspace-panel')?.classList.remove('ws-design-mode');
    this._setDesignBtn(!!this._wsProjectId);
    document.querySelectorAll('.ws-tree-file').forEach(f => {
      f.classList.toggle('ws-active', f.dataset.path === relPath);
    });

    const ext = relPath.split('.').pop().toLowerCase();
    if (!this._wsProjectId) {
      this._setInspectBtn(false);
      contentEl.innerHTML = '<div class="ws-empty">先在 CEO 控制台点一个项目，再看它的产物文件。</div>';
      return;
    }
    const url = this._wsFileUrl(relPath);

    // 换文件先把上一个预览的调试器收掉，避免按钮状态跨文件错乱
    this._detachInspector();

    if (['html', 'htm'].includes(ext)) {
      const frame = document.createElement('iframe');
      frame.className = 'ws-preview-frame';
      frame.title = '效果预览';
      frame.src = url;
      contentEl.innerHTML = '';
      contentEl.appendChild(frame);
      this._wsFrame = frame;
      this._setInspectBtn(true);
      // iframe 内部跳转/刷新后要把调试器重新挂上
      frame.addEventListener('load', () => {
        if (this._inspectOn) this._attachInspector();
      });
      return;
    }
    this._setInspectBtn(false);
    if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp'].includes(ext)) {
      contentEl.innerHTML = `<img class="ws-preview-img" src="${this._escHtml(url)}" alt="${this._escHtml(relPath)}" />`;
      return;
    }
    try {
      const resp = await fetch(url);
      const text = await resp.text();
      if (['md', 'markdown'].includes(ext)) {
        contentEl.innerHTML = `<div class="md-rendered">${this._renderMarkdown(text)}</div>`;
      } else if (ext === 'pdf') {
        contentEl.innerHTML = `<iframe class="ws-preview-frame" src="${this._escHtml(url)}" title="PDF 预览"></iframe>`;
      } else {
        contentEl.innerHTML = `<pre class="ws-preview-text">${this._escHtml(text)}</pre>`;
      }
    } catch (err) {
      contentEl.innerHTML = `<div class="ws-empty">读取失败：${this._escHtml(err.message)}</div>`;
    }
  }

  /* ===== UI 设计器（空白画布画布局 → 交给 AI 实现） ===== */

  _setDesignBtn(visible) {
    const btn = document.getElementById('ws-design-btn');
    if (!btn) return;
    btn.classList.toggle('hidden', !visible);
    if (!visible) this._designOn = false;
    this._paintDesignBtn();
  }

  _paintDesignBtn() {
    const btn = document.getElementById('ws-design-btn');
    if (!btn) return;
    btn.textContent = this._designOn ? '\u{1F3A8} 设计中' : '\u{1F3A8} 设计';
    btn.classList.toggle('ws-design-on', !!this._designOn);
    btn.title = this._designOn
      ? '正在设计稿里：拖框标元素，改完点「交给 AI 实现」'
      : '在空白画布上拖框标出布局，再交给 AI 写成代码';
  }

  _toggleDesigner() {
    if (this._designOn) { this._closeDesigner(); return; }
    if (!this._wsProjectId) {
      this._showToast('先在工作区里选一个项目', 'info', 4000);
      return;
    }
    if (!window.OmcDesigner) {
      this._showToast('设计器脚本没加载上（designer.js）', 'error', 5000);
      return;
    }
    const contentEl = document.getElementById('ws-preview-content');
    if (!contentEl) return;
    // 调试器会让位给设计器，避免两套交互打架
    this._detachInspector();
    this._setInspectBtn(false);
    const pid = String(this._wsProjectId).split('/')[0];
    document.getElementById('workspace-panel')?.classList.add('ws-design-mode');
    window.OmcDesigner.mount(contentEl, {
      projectId: pid,
      onSend: (text) => { this._fillCeoInput(text); },
      onClose: () => { this._designOn = false; this._paintDesignBtn(); this._restoreAfterDesign(); },
      toast: (m, t) => this._showToast(m, t || 'info', 4000),
    });
    this._designOn = true;
    this._paintDesignBtn();
    const nameEl = document.getElementById('ws-preview-name');
    if (nameEl) nameEl.textContent = '\u{1F3A8} UI 设计稿';
  }

  _closeDesigner() {
    if (window.OmcDesigner && window.OmcDesigner.isOpen()) window.OmcDesigner.unmount();
    this._designOn = false;
    this._paintDesignBtn();
    this._restoreAfterDesign();
  }

  _restoreAfterDesign() {
    document.getElementById('workspace-panel')?.classList.remove('ws-design-mode');
    const contentEl = document.getElementById('ws-preview-content');
    if (!contentEl || !contentEl.closest('#workspace-panel')) return;
    if (this._wsCurrentFile) { this._wsPreview(this._wsCurrentFile); return; }
    contentEl.innerHTML = '<div class="ws-empty">点左侧文件查看内容，或点「\u{1F3A8} 设计」在空白画布上画 UI 布局。</div>';
    const nameEl = document.getElementById('ws-preview-name');
    if (nameEl) nameEl.textContent = '未选择文件';
  }

  /* ===== 预览界面调试器（框元素 / 拖动改 UI / 取代码给 EA） ===== */

  _setInspectBtn(visible) {
    const btn = document.getElementById('ws-inspect-btn');
    if (!btn) return;
    btn.classList.toggle('hidden', !visible);
    if (!visible) this._inspectOn = false;
    this._paintInspectBtn();
  }

  _paintInspectBtn() {
    const btn = document.getElementById('ws-inspect-btn');
    if (!btn) return;
    btn.textContent = this._inspectOn ? '\u{1F41E} 调试中' : '\u{1F41E} 调试';
    btn.classList.toggle('ws-inspect-on', !!this._inspectOn);
    btn.title = this._inspectOn
      ? '调试已开启：点元素可拖动，右键取代码，Esc 退出'
      : '框出页面里所有元素，可拖动调整、右键取代码发给 EA';
  }

  _detachInspector() {
    try { this._wsFrame?.contentWindow?.__OMC_INSPECT__?.stop(); } catch (e) { /* 忽略 */ }
    this._wsFrame = null;
    this._inspectOn = false;
  }

  _toggleInspect() {
    const fr = this._wsFrame;
    if (!fr) {
      this._showToast('先在工作区里预览一个 HTML 文件，再点调试', 'info', 4000);
      return;
    }
    this._inspectOn = !this._inspectOn;
    this._paintInspectBtn();
    if (this._inspectOn) {
      this._attachInspector();
      this._showToast('调试已开启：绿色框是元素，拖动可移动，右键把代码发给 EA', 'success', 5000);
    } else {
      try { fr.contentWindow?.__OMC_INSPECT__?.stop(); } catch (e) { /* 忽略 */ }
    }
  }

  /** 把 inspect.js 注入到预览 iframe（同源，可直接操作其 DOM）。 */
  _attachInspector() {
    const fr = this._wsFrame;
    if (!fr) return;
    const win = fr.contentWindow;
    const doc = fr.contentDocument;
    if (!win || !doc) return;
    if (doc.readyState !== 'complete' || !doc.body) {
      fr.addEventListener('load', () => { if (this._inspectOn) this._attachInspector(); }, { once: true });
      return;
    }
    try { win.__OMC_FILE__ = this._wsCurrentFile; } catch (e) { return; }
    if (win.__OMC_INSPECT__) { win.__OMC_INSPECT__.start(); return; }
    if (doc.getElementById('omc-inspect-script')) return;
    const s = doc.createElement('script');
    s.id = 'omc-inspect-script';
    s.src = '/inspect.js?v=' + Date.now();
    s.onload = () => {
      // 用户在脚本加载期间又点了一次关掉，就别再自动开启
      if (!this._inspectOn) return;
      try { win.__OMC_INSPECT__?.start(); } catch (e) { /* 忽略 */ }
    };
    s.onerror = () => this._showToast('调试器脚本加载失败（/inspect.js）', 'error', 5000);
    (doc.head || doc.documentElement).appendChild(s);
  }

  /** 在源码文本里按元素特征找行号 + 上下文代码。 */
  _locateInText(src, feat) {
    if (!src || !feat || !feat.tag) return null;
    const lines = src.split('\n');
    const starts = [];
    let acc = 0;
    for (const ln of lines) { starts.push(acc); acc += ln.length + 1; }
    const lineOf = (off) => {
      let lo = 0, hi = starts.length - 1, ans = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (starts[mid] <= off) { ans = mid; lo = mid + 1; } else { hi = mid - 1; }
      }
      return ans;
    };
    const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('<' + feat.tag + '(?=[\\s>/])[^>]*>', 'gi');
    const hits = [];
    let m;
    while ((m = re.exec(src)) !== null) {
      const tagText = m[0];
      let score = 0;
      if (feat.id) {
        const idRe = new RegExp('\\bid\\s*=\\s*["\']' + escRe(feat.id) + '["\']', 'i');
        if (idRe.test(tagText)) score += 40;
      }
      const cls = feat.classes || [];
      if (cls.length) {
        const cm = tagText.match(/class\s*=\s*["']([^"']*)["']/i);
        if (cm) {
          const have = cm[1].split(/\s+/);
          for (const c of cls) if (have.indexOf(c) >= 0) score += 6;
        }
      }
      if (feat.text && feat.text.length >= 2) {
        // 只看这个标签自己包裹的范围，别把后面兄弟元素的文字算进来
        let zone = src.slice(m.index, m.index + 600);
        const close = zone.indexOf('</' + feat.tag);
        if (close > 0) zone = zone.slice(0, close);
        zone = zone.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
        if (zone.indexOf(feat.text.slice(0, 24)) >= 0) score += 12;
      }
      if (score > 0) hits.push({ index: m.index, end: m.index + tagText.length, score });
      if (hits.length > 400) break;
    }
    if (!hits.length) return null;
    hits.sort((a, b) => b.score - a.score);
    const best = hits[0];
    if (best.score < 6) return null;
    const from = Math.max(0, lineOf(best.index) - 2);
    const to = Math.min(lines.length - 1, lineOf(best.end) + 2);
    return {
      line: lineOf(best.index) + 1,
      from: from + 1,
      to: to + 1,
      code: lines.slice(from, to + 1).join('\n'),
      score: best.score,
      ambiguous: hits.length > 1 && hits[1].score === best.score,
    };
  }

  /** iframe 里的调试器把元素/改动回传过来，拼成一段可直接发给 EA 的指令。 */
  async _sendInspectPrompt(payload) {
    const file = (payload && payload.file) || this._wsCurrentFile || '';
    const feat = payload && payload.feat;
    const changes = (payload && payload.allChanges) || [];
    const mine = (payload && payload.changes) || [];
    const out = [];

    if (feat) {
      let loc = null;
      try {
        if (file) {
          const src = await fetch(this._wsFileUrl(file), { cache: 'no-store' }).then(r => r.text());
          loc = this._locateInText(src, feat);
        }
      } catch (e) { /* 定位失败也要把内容发出去 */ }

      out.push('【UI 调试】' + (file || '页面'));
      out.push('元素：' + feat.tag
        + (feat.id ? '#' + feat.id : '')
        + ((feat.classes && feat.classes.length) ? '.' + feat.classes.join('.') : '')
        + (feat.text ? ' 「' + feat.text.slice(0, 30) + '」' : ''));
      if (feat.path) out.push('选择器：' + feat.path);
      if (loc) {
        out.push('位置：' + file + ' 第 ' + loc.line + ' 行（下面是 ' + loc.from + '-' + loc.to + ' 行源码）'
          + (loc.ambiguous ? '；同类元素不止一个，按选择器确认' : ''));
        out.push('');
        out.push('```html');
        out.push(loc.code);
        out.push('```');
      } else {
        out.push('位置：源码里没直接找到这个元素（可能是脚本动态生成的），请按上面的选择器找。');
        if (feat.outer) {
          out.push('');
          out.push('元素 HTML：');
          out.push('```html');
          out.push(feat.outer.slice(0, 320));
          out.push('```');
        }
      }
    } else {
      out.push('【UI 调试】' + (file || '页面') + ' —— 我在预览里调整了版面，请把下面这些改动落到代码里');
    }

    const list = feat ? mine : changes;
    if (list.length) {
      out.push('');
      out.push(feat ? '我在这个元素上做的调整：' : '我在预览里做的调整：');
      for (const c of list) {
        const kind = c.kind === 'move' ? '移动' : (c.kind === 'resize' ? '尺寸' : '文字');
        out.push('- ' + kind + '｜' + (c.sel || c.label || '') + '：' + c.before + ' → ' + c.after);
      }
    }

    out.push('');
    out.push(list.length
      ? '请把上面的调整落到源码里（改对应元素的样式/结构），其它地方别动。我要改的是：'
      : '请按上面的信息找到这段代码。我要改的是：');
    this._fillCeoInput(out.join('\n'));
  }

  /** 把调试信息塞进 CEO 输入框，光标停在末尾等用户补一句话。 */
  _fillCeoInput(text) {
    const el = document.getElementById('ceo-conv-input');
    const visible = el && el.offsetParent !== null;
    if (visible) {
      el.value = text;
      try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) { /* 忽略 */ }
      el.focus();
      try { el.selectionStart = el.selectionEnd = el.value.length; } catch (e) { /* 忽略 */ }
      try { el.scrollIntoView({ block: 'nearest' }); } catch (e) { /* 忽略 */ }
      this._showToast('代码已放进 CEO 输入框，补一句「想怎么改」再回车', 'success', 5000);
      return;
    }
    try {
      navigator.clipboard.writeText(text).then(
        () => this._showToast('CEO 输入框当前不可见，内容已复制到剪贴板，切回 CEO 控制台粘贴即可', 'info', 6000),
        () => this._showToast('CEO 输入框当前不可见，请先打开 CEO 控制台', 'error', 6000),
      );
    } catch (e) {
      this._showToast('CEO 输入框当前不可见，请先打开 CEO 控制台', 'error', 6000);
    }
  }


  /** 关闭工作区：代码/记录全保留，只把对话和项目入口收起来，可随时恢复。 */
  _closeWorkspace(projectId, displayName = '') {
    const label = displayName || projectId;
    const msg = `关闭工作区「${label}」？\n\n`
      + `· 代码、产物、任务记录、对话历史全部保留在磁盘上，不删任何文件\n`
      + `· 这个工作区的对话会暂时从这里隐藏\n`
      + `· 左上角项目区 / 项目墙里不再显示它\n\n`
      + `之后随时可以在左侧「已关闭」里重新打开，聊天记录接着用。\n`
      + `（要彻底删掉记录才用「删除项目」。）`;
    if (!confirm(msg)) return;
    fetch(`/api/projects/${encodeURIComponent(projectId)}/close`, { method: 'POST' })
      .then(r => r.json().then(d => ({ ok: r.ok, d })))
      .then(({ ok, d }) => {
        if (!ok || d.status !== 'closed') throw new Error(d.detail || d.error || '关闭失败');
        this.logEntry('CEO', `Workspace "${label}" closed (code kept)`, 'ceo');
        this._showToast(`已关闭工作区「${label}」——代码保留，可从「已关闭」恢复`, 'success', 5000);
        // 关闭的正好是当前打开的项目：清掉选中态，回到 EA 对话
        if ((this._currentCeoProject || '').split('/')[0] === projectId) {
          this._currentCeoProject = null;
          this._currentConvId = null;
          this._ceoTerm?.showChat?.(null, []);
          this._openEaChat?.();
        }
        if ((this._wsProjectId || '').split('/')[0] === projectId) {
          this._wsProjectId = null;
          this._wsProjectDir = '';
          this._wsFiles = [];
          this._wsCurrentFile = '';
        }
        document.getElementById('project-modal')?.classList.add('hidden');
        this.updateProjectsPanel();
        this._refreshCeoProjectList();
        this.loadActiveProjects();
      })
      .catch(err => this._showToast(`关闭失败：${err.message}`, 'error', 6000));
  }

  /** 重新打开一个已关闭（或历史归档）的工作区。 */
  _reopenWorkspace(projectId, displayName = '') {
    const label = displayName || projectId;
    if (!confirm(`重新打开工作区「${label}」？\n\n代码和聊天记录都在，打开后会回到左上角项目区。`)) return;
    fetch(`/api/projects/${encodeURIComponent(projectId)}/reopen`, { method: 'POST' })
      .then(r => r.json().then(d => ({ ok: r.ok, d })))
      .then(({ ok, d }) => {
        if (!ok || !d.reopened) throw new Error(d.detail || d.error || '打开失败');
        this._showToast(`已重新打开「${label}」`, 'success', 4000);
        this.updateProjectsPanel();
        this._refreshCeoProjectList();
        this.loadActiveProjects();
      })
      .catch(err => this._showToast(`打开失败：${err.message}`, 'error', 6000));
  }

  _archiveProject(projectId) {
    fetch(`/api/projects/${encodeURIComponent(projectId)}/archive`, { method: 'POST' })
      .then(r => r.json())
      .then(data => {
        if (data.status === 'archived') {
          this.logEntry('CEO', `Project "${projectId}" archived`, 'ceo');
          this.updateProjectsPanel();
          this._refreshCeoProjectList();
          this.loadActiveProjects();
          document.getElementById('project-modal').classList.add('hidden');
        }
      })
      .catch(err => console.error('[archiveProject] failed:', err));
  }

  _deleteProject(projectId, displayName = '') {
    const label = displayName || projectId;
    const msg = `⚠ 删除项目「${label}」？\n\n`
      + `会删除一人公司里这个项目的全部记录、迭代、任务与产物（不可恢复）；\n`
      + `如果是「导入工作空间」来的项目，只删除公司里的项目记录，你磁盘上的原始代码目录不会被改动。\n\n`
      + `只是想先收起这个工作区（代码和对话都保留）→ 点「关闭工作区」，不要删除。\n`
      + `只想让它停下来请用「停止」。`;
    if (!confirm(msg)) return;
    fetch(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' })
      .then(r => {
        if (!r.ok) throw new Error(`服务器返回 ${r.status}`);
        return r.json();
      })
      .then(data => {
        if (data.status !== 'deleted') throw new Error(data.detail || data.error || '删除失败');
        this.logEntry('CEO', `Project "${label}" deleted`, 'ceo');
        this._showToast(`已删除项目「${label}」`, 'success', 4000);
        if ((data.leftover || []).length) {
          this._showToast('有文件被后台任务占用没删干净，可点「🧹」清理残留目录', 'error', 7000);
        }
        // 本地缓存与选中态清理：不清理的话工作区/流程图会一直指向已删除的项目
        try {
          localStorage.removeItem(`omc_flow_graph_${projectId}`);
          localStorage.removeItem('omc_import_last_path');
          if (localStorage.getItem('omc_last_project_id') === projectId) {
            localStorage.removeItem('omc_last_project_id');
          }
        } catch (e) { /* 忽略 */ }
        this._flowEmptyProjects?.delete(projectId);
        if (this._wsProjectId === projectId) {
          this._wsProjectId = null;
          this._wsProjectDir = '';
          this._wsFiles = [];
          this._wsCurrentFile = '';
          document.getElementById('ws-project-label') && (document.getElementById('ws-project-label').textContent = '未选中项目（点一个项目）');
          document.getElementById('ws-tree') && (document.getElementById('ws-tree').innerHTML = '<div class="ws-tree-empty">选中项目后显示产物</div>');
        }
        if (this._currentCeoProject === projectId) {
          this._currentCeoProject = null;
          this._currentConvId = null;
          this._ceoTerm?.showChat?.(null, []);
        }
        document.getElementById('flow-modal')?.classList.add('hidden');
        document.getElementById('project-modal')?.classList.add('hidden');
        this.updateProjectsPanel();
        this._refreshCeoProjectList?.();
      })
      .catch(err => {
        this._showToast(`删除失败：${err.message}`, 'error', 6000);
        this.logEntry('系统', `Failed to delete project: ${err.message}`, 'system');
      });
  }

  /** 清理项目库里已删除项目留下的残骸目录（不会出现在列表里、也删不掉的那些）。 */
  async _gcProjects() {
    try {
      const preview = await fetch('/api/projects/gc?dry_run=1', { method: 'POST' }).then(r => r.json());
      const list = preview.removed || [];
      if (!list.length) {
        this._showToast('没有需要清理的残留目录', 'info', 4000);
        return;
      }
      const shown = list.slice(0, 10).join('\n');
      const more = list.length > 10 ? `\n… 另外 ${list.length - 10} 个` : '';
      if (!confirm(`发现 ${list.length} 个残留目录（已经没有项目数据，列表里也看不到）：\n\n${shown}${more}\n\n清理它们？只删这些空壳，正常项目和你的源码目录都不动。`)) return;
      const data = await fetch('/api/projects/gc', { method: 'POST' }).then(r => r.json());
      const n = (data.removed || []).length;
      const bad = (data.failed || []).length;
      if (n) this._showToast(`已清理 ${n} 个残留项目目录`, 'success', 5000);
      if (bad) this._showToast(`${bad} 个目录被占用，稍后再试`, 'error', 6000);
      this.updateProjectsPanel();
    } catch (err) {
      this._showToast(`清理失败：${err.message}`, 'error', 6000);
    }
  }

  loadActiveProjects() {
    // Replaced by CEO Terminal — refresh sessions instead
    this._refreshCeoProjectList();
  }

  // ===== Admin Reload =====
  adminReload() {
    const btn = document.getElementById('reload-toolbar-btn');
    btn.disabled = true;
    btn.title = '正在重新加载…';
    fetch('/api/admin/reload', { method: 'POST' })
      .then(r => r.json())
      .then(data => {
        const updated = (data.employees_updated || []).length;
        const added = (data.employees_added || []).length;
        this.logEntry('系统', `Reloaded: ${updated} updated, ${added} added`, 'system');
      })
      .catch(err => {
        this.logEntry('系统', `Reload failed: ${err.message}`, 'system');
      })
      .finally(() => {
        btn.disabled = false;
        btn.title = '重新加载数据';
      });
  }

  async openTalentPool() {
    try {
      const resp = await fetch('/api/talent-pool');
      const data = await resp.json();
      this._renderTalentPool(data);
      document.getElementById('talent-pool-modal').classList.remove('hidden');
    } catch (e) {
      console.error('Failed to load talent pool:', e);
    }
  }

  closeTalentPool() {
    document.getElementById('talent-pool-modal').classList.add('hidden');
  }

  _renderTalentPool(data) {
    const badge = document.getElementById('talent-pool-source-badge');
    badge.textContent = data.source === 'api' ? 'API' : 'Local';
    badge.className = 'talent-pool-badge ' + (data.source === 'api' ? 'api' : 'local');

    const list = document.getElementById('talent-pool-list');
    list.innerHTML = '';

    if (!data.talents || data.talents.length === 0) {
      list.innerHTML = '<div style="text-align:center;color:var(--text-muted);padding:20px;">暂无可选人才</div>';
      return;
    }

    for (const t of data.talents) {
      const card = document.createElement('div');
      card.className = 'talent-pool-card';
      card.innerHTML = `
        <div class="talent-name">${t.name || t.talent_id}</div>
        <div class="talent-role">${t.role || ''}</div>
        <div class="talent-skills">
          ${(t.skills || []).map(s => `<span class="skill-tag">${s}</span>`).join('')}
        </div>
        <div class="talent-status">${t.status === 'purchased' ? '✓ Purchased' : 'Local'}</div>
      `;
      list.appendChild(card);
    }
  }

  // ===== Background Tasks =====

  openBackgroundTasks() {
    document.getElementById('bg-tasks-modal').classList.remove('hidden');
    this._bgTaskSelected = null;
    this._bgTaskXterm = null;
    this._fetchBackgroundTasks();
  }

  closeBackgroundTasks() {
    document.getElementById('bg-tasks-modal').classList.add('hidden');
    this._bgTaskSelected = null;
    if (this._bgTaskXterm) { this._bgTaskXterm.dispose(); this._bgTaskXterm = null; }
  }

  async _fetchBackgroundTasks() {
    try {
      const resp = await fetch('/api/background-tasks');
      const data = await resp.json();
      this._renderBgTaskList(data.tasks);
      document.getElementById('bg-tasks-slots').textContent =
        `${data.running_count}/${data.max_concurrent} SLOTS`;
      // If selected task is in the list, refresh detail (re-fetch with output)
      if (this._bgTaskSelected) {
        const current = data.tasks.find(t => t.id === this._bgTaskSelected);
        if (current) this._fetchBgTaskDetail(this._bgTaskSelected);
      }
    } catch (e) {
      console.error('[bg-tasks] fetch error:', e);
    }
  }

  _renderBgTaskList(tasks) {
    // Sort: running first, then by started_at descending
    tasks.sort((a, b) => {
      if (a.status === 'running' && b.status !== 'running') return -1;
      if (a.status !== 'running' && b.status === 'running') return 1;
      return (b.started_at || '').localeCompare(a.started_at || '');
    });
    const el = document.getElementById('bg-tasks-list');
    if (!tasks.length) {
      el.innerHTML = '<div style="color:#555;font-size:10px;padding:12px;font-family:var(--font-mono);">暂无后台任务</div>';
      return;
    }
    const statusIcon = { running: '\u2588', completed: '\u2591', failed: '\u2573', stopped: '\u2592' };
    const statusColor = { running: '#44aa44', completed: '#666', failed: '#ff4444', stopped: '#aa4444' };
    let html = '';
    for (const t of tasks) {
      const selected = t.id === this._bgTaskSelected ? ' selected' : '';
      const dur = this._bgTaskDuration(t);
      const cmd = this._escHtml(t.command.length > 30 ? t.command.substring(0, 30) + '...' : t.command);
      html += `<div class="bg-task-item status-${t.status}${selected}" data-id="${t.id}">`;
      html += `<div class="bg-task-item-status" style="color:${statusColor[t.status] || '#666'}">${statusIcon[t.status] || '\u2591'} ${t.status.toUpperCase()} ${dur}</div>`;
      html += `<div class="bg-task-item-cmd">${cmd}</div>`;
      if (t.port) html += `<div class="bg-task-item-port">\u25B6 :${t.port}</div>`;
      html += '</div>';
    }
    el.innerHTML = html;
    el.querySelectorAll('.bg-task-item').forEach(item => {
      item.addEventListener('click', () => {
        this._bgTaskSelected = item.dataset.id;
        this._fetchBgTaskDetail(item.dataset.id);
        el.querySelectorAll('.bg-task-item').forEach(i => i.classList.remove('selected'));
        item.classList.add('selected');
      });
    });
  }

  async _fetchBgTaskDetail(taskId) {
    this._bgTaskSelected = taskId;
    try {
      const resp = await fetch(`/api/background-tasks/${taskId}?tail=200`);
      if (!resp.ok) return;
      const data = await resp.json();
      this._renderBgTaskDetail(data.task, data.output_tail);
      // No polling — WS background_task_update event triggers refresh
    } catch (e) {
      console.error('[bg-tasks] detail fetch error:', e);
    }
  }

  _renderBgTaskDetail(task, outputTail) {
    const el = document.getElementById('bg-tasks-detail');
    const statusColor = { running: '#44aa44', completed: '#666', failed: '#ff4444', stopped: '#aa4444' };

    let metaHtml = `<span style="color:${statusColor[task.status] || '#666'}">\u2588 ${task.status.toUpperCase()}</span>`;
    if (task.port) {
      const addr = task.address || `http://localhost:${task.port}`;
      metaHtml += `<span style="color:#aa44ff">\u25B6 <a href="${addr}" target="_blank" style="color:#aa44ff;">${addr}</a></span>`;
    }
    if (task.pid) metaHtml += `<span style="color:#555">PID ${task.pid}</span>`;
    if (task.started_by) metaHtml += `<span style="color:#555">by ${this._escHtml(task.started_by)}</span>`;
    const dur = this._bgTaskDuration(task);
    if (dur) metaHtml += `<span style="color:#555">${dur}</span>`;

    el.innerHTML = `
      <div class="bg-tasks-detail-header">
        <div class="bg-tasks-detail-cmd">${this._escHtml(task.command)}</div>
        <div class="bg-tasks-detail-desc">${this._escHtml(task.description)}</div>
        <div class="bg-tasks-detail-meta">${metaHtml}</div>
      </div>
      <div class="bg-tasks-detail-output" id="bg-tasks-output"></div>
      ${task.status === 'running' ? '<div class="bg-tasks-detail-actions"><button class="bg-tasks-stop-btn" id="bg-tasks-stop-btn">\u25A0 STOP</button></div>' : ''}
    `;

    const outputEl = document.getElementById('bg-tasks-output');
    if (this._bgTaskXterm) { this._bgTaskXterm.dispose(); }
    this._bgTaskXterm = new XTermLog(outputEl, { fontSize: 11 });
    if (outputTail) {
      for (const line of outputTail.split('\n')) {
        this._bgTaskXterm.writeln(line);
      }
    } else {
      this._bgTaskXterm.writeln(`${ANSI.gray}No output yet${ANSI.reset}`);
    }

    const stopBtn = document.getElementById('bg-tasks-stop-btn');
    if (stopBtn) {
      stopBtn.addEventListener('click', async () => {
        if (!confirm('Stop this background task?')) return;
        stopBtn.disabled = true;
        stopBtn.textContent = '正在停止…';
        try {
          await fetch(`/api/background-tasks/${task.id}/stop`, { method: 'POST' });
          // WS background_task_update event will update UI in-place
        } catch (e) {
          console.error('[bg-tasks] stop error:', e);
        }
      });
    }
  }

  _bgTaskDuration(task) {
    if (!task.started_at) return '';
    const start = new Date(task.started_at);
    const end = task.ended_at ? new Date(task.ended_at) : new Date();
    const s = Math.floor((end - start) / 1000);
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m${s % 60}s`;
    return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
  }

  _updateBgTaskListItem(taskData) {
    // In-place update of a bg task list item from WS payload
    const el = document.getElementById('bg-tasks-list');
    if (!el) return;
    const item = el.querySelector(`.bg-task-item[data-id="${taskData.id}"]`);
    if (item) {
      const statusIcon = { running: '\u2588', completed: '\u2591', failed: '\u2573', stopped: '\u2592' };
      const statusColor = { running: '#44aa44', completed: '#666', failed: '#ff4444', stopped: '#aa4444' };
      const statusEl = item.querySelector('.bg-task-item-status');
      if (statusEl) {
        statusEl.style.color = statusColor[taskData.status] || '#666';
        statusEl.textContent = `${statusIcon[taskData.status] || '\u2591'} ${zhTaskStatus(taskData.status).toUpperCase()} ${this._bgTaskDuration(taskData)}`;
      }
      item.className = `bg-task-item status-${taskData.status}${taskData.id === this._bgTaskSelected ? ' selected' : ''}`;
      // Update slots counter
      const slotsEl = document.getElementById('bg-tasks-slots');
      if (slotsEl && taskData.status !== 'running') {
        // Recount running items from DOM
        const runningCount = el.querySelectorAll('.bg-task-item.status-running').length;
        slotsEl.textContent = `${runningCount}/3 个并发位`;
      }
    } else {
      // New task not in DOM — full refresh needed (one-time)
      this._fetchBackgroundTasks();
    }
  }

  _updateBgTaskDetailStatus(taskData) {
    // Update the detail panel status from WS payload without full REST re-fetch
    const metaEl = document.querySelector('.bg-tasks-detail-meta');
    if (!metaEl) return;
    const statusColor = { running: '#44aa44', completed: '#666', failed: '#ff4444', stopped: '#aa4444' };
    // Update the first span (status)
    const statusSpan = metaEl.querySelector('span');
    if (statusSpan) {
      statusSpan.style.color = statusColor[taskData.status] || '#666';
      statusSpan.textContent = `\u2588 ${zhTaskStatus(taskData.status).toUpperCase()}`;
    }
    // If task finished, remove stop button and show final status
    if (taskData.status !== 'running') {
      const stopBtn = document.getElementById('bg-tasks-stop-btn');
      if (stopBtn) stopBtn.parentElement.remove();
    }
  }
}

// Global abort handler for task detail view
window._abortTask = async function(projectId) {
  if (!confirm('Abort this task? All related sub-tasks will be cancelled.')) return;
  try {
    const res = await fetch(`/api/task/${encodeURIComponent(projectId)}/abort`, { method: 'POST' });
    const data = await res.json();
    if (data.status === 'ok') {
      window.app.logEntry('CEO', `Task aborted (${data.cancelled} tasks cancelled)`, 'ceo');
      // Close the project modal
      document.getElementById('project-modal').classList.add('hidden');
    }
  } catch (err) {
    console.error('Abort failed:', err);
  }
};

// Global abort handler for individual agent task
window._abortAgentTask = async function(employeeId, taskId) {
  if (!confirm('Cancel this task?')) return;
  try {
    const res = await fetch(`/api/employee/${encodeURIComponent(employeeId)}/task/${encodeURIComponent(taskId)}/cancel`, { method: 'POST' });
    const data = await res.json();
    if (data.status === 'ok') {
      window.app.logEntry('CEO', `Task cancelled for ${employeeId}`, 'ceo');
      // WS agent_task_update event will update the task card in-place
    }
  } catch (err) {
    console.error('Cancel failed:', err);
  }
};

// Global file viewer for CEO report workspace files
window._ceoViewFile = function(url, filename) {
  try {
    const ext = (String(filename || '').split('.').pop() || '').toLowerCase();
    if (window.app && typeof window.app._openProjectFile === 'function') {
      window.app._openProjectFile(filename, url, ext);
    } else {
      window.open(url, '_blank', 'noopener');
    }
  } catch (err) {
    console.error('Failed to view file:', err);
  }
};

// Boot
window.app = new AppController();
