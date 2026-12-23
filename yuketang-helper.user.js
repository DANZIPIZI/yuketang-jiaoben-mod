// ==UserScript==
// @name         雨课堂刷课助手（未完成队列与PPT增强版）
// @namespace    https://github.com/DANZIPIZI/yuketang-jiaoben-mod
// @version      3.0.19
// @description  基于 Niuwh/yuketang-jiaoben 二次修改：支持雨课堂“未完成”列表逐项处理，可选只处理“计分”项并跳过选学，自动跳过“上课中”的课堂；PPT 自动翻阅（1.5s/页）与原生进度上报、内嵌视频播放、已完成跳过与异常自动恢复
// @author       DANZIPIZI（改自风之子）
// @license      GPL-3.0-only
// @homepageURL  https://github.com/DANZIPIZI/yuketang-jiaoben-mod
// @supportURL   https://github.com/DANZIPIZI/yuketang-jiaoben-mod/issues
// @match        *://*.yuketang.cn/*
// @match        *://*.gdufemooc.cn/*
// @run-at       document-start
// @icon         http://yuketang.cn/favicon.ico
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @connect      api.openai.com
// @connect      api.moonshot.cn
// @connect      api.deepseek.com
// @connect      dashscope.aliyuncs.com
// @connect      api.anthropic.com
// @connect      *
// @connect      cdn.jsdelivr.net
// @connect      unpkg.com
// @require      https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js
// @require      https://unpkg.com/tesseract.js@v2.1.0/dist/tesseract.min.js
// ==/UserScript==

/*
 * 版权与来源声明 / Attribution & License Notice
 * ------------------------------------------------------------------
 * 本脚本基于开源项目 Niuwh/yuketang-jiaoben (v3.0.6) 进行二次修改：
 *   - 原项目仓库：https://github.com/Niuwh/yuketang-jiaoben
 *   - 原版 Greasy Fork：https://greasyfork.org/zh-CN/scripts/466651
 *   - 原作者：风之子 (Niuwh, https://niuwh.cn) 及原项目贡献者
 *
 * 二次修改：DANZIPIZI (GitHub: https://github.com/DANZIPIZI/yuketang-jiaoben-mod)
 * 修改日期：2026-12-22
 * 开源协议：GNU General Public License v3.0 (GPL-3.0-only)
 *
 * 免责声明 / Disclaimer：
 *   本脚本仅作前端技术学习与研究交流之用，完全开源免费。
 *   请严格遵守所在学校及平台的相关规定与学术诚信要求。
 *   使用本脚本所产生的一切后果均由使用者自行承担，原作者与二次修改者不承担任何责任。
 */

(() => {
  'use strict';

  let panel; // UI 面板实例后置初始化

  // ---- 脚本配置，用户可修改 ----
  const Config = {
    version: '3.0.19',    // 版本号
    playbackRate: 2,      // 视频播放倍速
    pptInterval: 1500,    // PPT每页停留时间（毫秒）
    unfinishedRefreshDelay: 1500,  // 完成后未完成列表尚未同步时，每次自动刷新前的等待（毫秒）
    unfinishedMaxAutoRefresh: 6,   // 连续刷新仍未同步时改为重新进入该项检查，不再无限空刷或停住
    unfinishedRecoveryDelay: 3000, // 自动重进/恢复前的缓冲等待（毫秒）
    storageKeys: {        // 使用者勿动
      progress: '[雨课堂脚本]刷课进度信息',
      ai: 'ykt_ai_conf',
      proClassCount: 'pro_lms_classCount',
      feature: 'ykt_feature_conf', // 是否开启AI作答/自动评论
      pendingAutoStart: 'ykt_pending_auto_start',
      unfinishedQueue: 'ykt_unfinished_queue', // “未完成”列表逐项处理的断点
      queueTabResume: 'ykt_queue_tab_resume', // 仅当前标签页有效的队列续跑标记
      userArmed: 'ykt_user_armed_v1', // 只有用户在本标签页亲手点击“开始刷课”才授予的启动许可
      stopSignal: 'ykt_local_stop_signal' // 同标签页所有助手实例共享的停止信号
    }
  };

  // 页面内同步停止闸门：停止后所有等待/翻页/跳转流程立即收尾，不依赖 reload 的时机
  const StopGate = {
    stopped: false,
    waiters: new Set(),
    stop() {
      this.stopped = true;
      try {
        sessionStorage.setItem(Config.storageKeys.stopSignal, String(Date.now()));
      } catch (_) { }
      const pending = [...this.waiters];
      this.waiters.clear();
      for (const wake of pending) wake();
    },
    isStopped() {
      if (this.stopped) return true;
      try {
        if (sessionStorage.getItem(Config.storageKeys.stopSignal)) {
          this.stopped = true;
          return true;
        }
      } catch (_) { }
      return false;
    },
    reset() {
      this.stopped = false;
      this.waiters.clear();
      try {
        sessionStorage.removeItem(Config.storageKeys.stopSignal);
      } catch (_) { }
    },
    wait(ms = 1000) {
      return new Promise(resolve => {
        if (this.isStopped()) {
          resolve(false);
          return;
        }
        let settled = false;
        const finish = value => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.waiters.delete(cancel);
          resolve(value);
        };
        const cancel = () => finish(false);
        const timer = setTimeout(() => finish(true), Math.max(0, Number(ms) || 0));
        this.waiters.add(cancel);
      });
    }
  };
  try {
    const host = unsafeWindow;
    host.__yktStopGates = host.__yktStopGates || [];
    if (!host.__yktStopGates.includes(StopGate)) host.__yktStopGates.push(StopGate);
  } catch (_) { }

  const Utils = {
    // 短暂睡眠，等待网页加载
    sleep: (ms = 1000) => StopGate.wait(ms),
    stopAllInstances() {
      try {
        const gates = unsafeWindow.__yktStopGates || [];
        for (const gate of gates) gate.stop();
      } catch (_) { }
      StopGate.stop();
    },
    // 将一个 JSON 字符串解析为 JavaScript 对象
    safeJSONParse(value, fallback) {
      try {
        return JSON.parse(value);
      } catch (_) {
        return fallback;
      }
    },
    // 每隔一段时间检查某个条件是否满足（通过 checker 函数），如果满足就成功返回；如果超时仍未满足，就失败返回
    poll(checker, { interval = 1000, timeout = 20000 } = {}) {
      if (StopGate.isStopped()) return Promise.resolve(false);
      return new Promise(resolve => {
        const start = Date.now();
        const timer = setInterval(() => {
          if (StopGate.isStopped()) {
            clearInterval(timer);
            resolve(false);
            return;
          }
          if (checker()) {
            clearInterval(timer);
            resolve(true);
            return;
          }
          if (Date.now() - start > timeout) {
            clearInterval(timer);
            resolve(false);
          }
        }, interval);
      });
    },
    // 使用UI课程完成度来判别是否完成课程
    isProgressDone(text) {
      if (!text) return false;
      return text.includes('100%') || text.includes('99%') || text.includes('98%') || text.includes('已完成');
    },
    // 主要是规避firefox会创建多个iframe的问题
    inIframe() {
      return window.top !== window.self;
    },
    // 下滑到最底部，触发课程加载
    scrollToBottom(containerSelector) {
      const el = document.querySelector(containerSelector);
      if (el) el.scrollTop = el.scrollHeight;
    },
    getCurrentClassroomId() {
      const query = new URLSearchParams(location.search);
      const queryId = query.get('classroom_id') || query.get('classroomId') || query.get('cid');
      if (queryId) return queryId;

      const path = location.pathname;
      return path.match(/^\/ai-workspace\/lms-graph\/([^/]+)/)?.[1]
        || path.match(/^\/v2\/web\/studentLog\/([^/]+)/)?.[1]
        || path.match(/^\/pro\/lms\/[^/]+\/([^/]+)/)?.[1]
        || path.match(/^\/v2\/web\/studentcards?\/([^/]+)/i)?.[1]
        || path.match(/^\/v2\/web\/xcloud\/(?:video|audio)-student\/([^/]+)/i)?.[1]
        || path.match(/^\/v2\/web\/cloud\/student\/[^/]+\/([^/]+)/)?.[1]
        || path.match(/\/(\d+)\/studycontent$/)?.[1]
        || '';
    },
    returnUrl() { // 得到课程开始的url
      if (location.pathname.includes('/v2/web/studentLog/') || location.pathname.includes('pro/lms/')) {
        return location.href
      }
      return ""
    },
    isSupportedLearningPage() {
      const path = location.pathname;
      return path.includes('/ai-workspace/lms-graph/')
        || path.includes('/v2/web/')
        || path.includes('/pro/lms/');
    },
    isUnfinishedStudyPage() {
      if (/\/unfinished(?:\/|$)/i.test(location.pathname)) return true;
      if (new URLSearchParams(location.search).get('tab') === 'unfinished') return true;
      return Boolean(document.querySelector('.unfinished-study-host, .unfinished-study'));
    },
    getUnfinishedTabUrl() {
      const url = new URL(location.href);
      url.searchParams.set('tab', 'unfinished');
      return url.href;
    },
    waitForMountTarget(timeout = 15000) {
      const getTarget = () => document.body || document.documentElement;
      const existing = getTarget();
      if (existing) return Promise.resolve(existing);

      return new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          observer.disconnect();
          clearTimeout(timer);
          resolve(getTarget());
        };
        const observer = new MutationObserver(() => {
          if (getTarget()) finish();
        });
        observer.observe(document, { childList: true, subtree: true });
        document.addEventListener('DOMContentLoaded', finish, { once: true });
        window.addEventListener('load', finish, { once: true });
        const timer = setTimeout(finish, timeout);
      });
    },
    async getDDL(media = null) {
      const element = media || document.querySelector('video') || document.querySelector('audio');

      const fallback = 180_000;
      if (!element) return fallback;

      let duration = Number(element.duration);
      if (!Number.isFinite(duration) || duration <= 0) {
        await new Promise(resolve => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            element.removeEventListener('loadedmetadata', finish);
            element.removeEventListener('error', finish);
            clearTimeout(timer);
            resolve();
          };
          element.addEventListener('loadedmetadata', finish, { once: true });
          element.addEventListener('error', finish, { once: true });
          const timer = setTimeout(finish, 8000);
          if (element.readyState >= 1) finish();
        });
        duration = Number(element.duration);
      }
      if (!Number.isFinite(duration) || duration <= 0) return fallback;

      const elementDurationMs = duration * 1000;               // 转为秒
      const timeout = Math.max(elementDurationMs * 3, 10_000); // 至少 10 秒（防极短视频）;
      return timeout;
    },
    // 关闭雨课堂的挂机/离开检测弹窗，避免遮罩拦截刷课流程
    dismissPopups() {
      const wrappers = document.querySelectorAll('.el-dialog__wrapper, .el-message-box__wrapper');
      for (const wrapper of wrappers) {
        const style = getComputedStyle(wrapper);
        const rect = wrapper.getBoundingClientRect();
        if (style.display === 'none' || style.visibility === 'hidden' || rect.width === 0) continue;
        const text = wrapper.innerText || '';
        const buttons = [...wrapper.querySelectorAll('button')];
        const clickBtn = label => {
          const btn = buttons.find(b => (b.innerText || '').trim().includes(label));
          if (btn) btn.click();
        };
        if (text.includes('好好学习') || text.includes('继续观看')) {
          clickBtn('继续观看');
        } else if (text.includes('报告老师')) {
          clickBtn('取消');
        }
      }
    }
  };

  // ---- 存储工具 ----
  const Store = {
    getProgress(url) {
      const raw = localStorage.getItem(Config.storageKeys.progress);
      const all = Utils.safeJSONParse(raw, {}) || { url: { outside: 0, inside: 0 } };
      if (!all[url]) {
        all[url] = { outside: 0, inside: 0 };
        localStorage.setItem(Config.storageKeys.progress, JSON.stringify(all));
      }
      return { all, current: all[url] };
    },
    setProgress(url, outside, inside = 0) {
      const raw = localStorage.getItem(Config.storageKeys.progress);
      const all = Utils.safeJSONParse(raw, {});
      all[url] = { outside, inside };
      localStorage.setItem(Config.storageKeys.progress, JSON.stringify(all));
    },
    removeProgress(url) {
      const raw = localStorage.getItem(Config.storageKeys.progress);
      const all = Utils.safeJSONParse(raw, {});
      delete all[url];
      localStorage.setItem(Config.storageKeys.progress, JSON.stringify(all));
    },
    getAIConf() {
      const raw = localStorage.getItem(Config.storageKeys.ai);
      const saved = Utils.safeJSONParse(raw, {}) || {};
      const conf = {
        url: saved.url ?? "https://api.deepseek.com/chat/completions",
        key: saved.key ?? "sk-xxxxxxx",
        model: saved.model ?? "deepseek-chat",
        apiFormat: saved.apiFormat ?? "openai", // openai 或 anthropic
        authMethod: saved.authMethod ?? "bearer", // bearer 或 x-api-key
      };
      localStorage.setItem(Config.storageKeys.ai, JSON.stringify(conf));
      return conf;
    },
    setAIConf(conf) {
      localStorage.setItem(Config.storageKeys.ai, JSON.stringify(conf));
    },
    getProClassCount() {
      const value = localStorage.getItem(Config.storageKeys.proClassCount);
      return value ? Number(value) : 1;
    },
    setProClassCount(count) {
      localStorage.setItem(Config.storageKeys.proClassCount, count);
    },
    getFeatureConf() {
      const raw = localStorage.getItem(Config.storageKeys.feature);
      const saved = Utils.safeJSONParse(raw, {}) || {};
      const conf = {
        autoAI: saved.autoAI ?? false,
        autoComment: saved.autoComment ?? false,
        onlyScore: saved.onlyScore ?? false,
      };
      localStorage.setItem(Config.storageKeys.feature, JSON.stringify(conf));
      return conf;
    },
    setFeatureConf(conf) {
      localStorage.setItem(Config.storageKeys.feature, JSON.stringify(conf));
    },
    getPendingAutoStart() {
      const raw = localStorage.getItem(Config.storageKeys.pendingAutoStart);
      const saved = Utils.safeJSONParse(raw, null);
      if (!saved || !saved.classroomId || !saved.ts) return null;
      // 排队处理时，单项视频可能较长，保留 4 小时供子页面完成后自动回到目录
      if (Date.now() - saved.ts > 4 * 60 * 60 * 1000) {
        localStorage.removeItem(Config.storageKeys.pendingAutoStart);
        return null;
      }
      return saved;
    },
    setPendingAutoStart(classroomId = '', returnUrl = '') {
      if (!classroomId) return;
      const prev = this.getPendingAutoStart() || {};
      localStorage.setItem(Config.storageKeys.pendingAutoStart, JSON.stringify({
        classroomId,
        returnUrl: returnUrl || prev.returnUrl || '',
        ts: Date.now()
      }));
    },
    clearPendingAutoStart() {
      localStorage.removeItem(Config.storageKeys.pendingAutoStart);
    },
    getUnfinishedQueue() {
      const raw = localStorage.getItem(Config.storageKeys.unfinishedQueue);
      const state = Utils.safeJSONParse(raw, null);
      if (!state || typeof state !== 'object' || !state.classroomId) return null;
      if (Date.now() - Number(state.updatedAt || 0) > 24 * 60 * 60 * 1000) {
        localStorage.removeItem(Config.storageKeys.unfinishedQueue);
        return null;
      }
      return state;
    },
    setUnfinishedQueue(state) {
      if (!state) return;
      state.updatedAt = Date.now();
      localStorage.setItem(Config.storageKeys.unfinishedQueue, JSON.stringify(state));
    },
    clearUnfinishedQueue() {
      localStorage.removeItem(Config.storageKeys.unfinishedQueue);
    },
    setQueueTabResume(active = true) {
      if (active) sessionStorage.setItem(Config.storageKeys.queueTabResume, '1');
      else sessionStorage.removeItem(Config.storageKeys.queueTabResume);
    },
    hasQueueTabResume() {
      return sessionStorage.getItem(Config.storageKeys.queueTabResume) === '1';
    },
    setUserArmed(active = true) {
      if (active) sessionStorage.setItem(Config.storageKeys.userArmed, '1');
      else sessionStorage.removeItem(Config.storageKeys.userArmed);
    },
    hasUserArmed() {
      return sessionStorage.getItem(Config.storageKeys.userArmed) === '1';
    },
    markUnfinishedTargetResult(completed) {
      const state = this.getUnfinishedQueue();
      if (!state?.current) return false;
      state.current.targetCompleted = Boolean(completed);
      state.current.targetFinishedAt = Date.now();
      state.current.lastAttemptSucceeded = Boolean(completed);
      if (completed) state.current.autoRefreshes = 0;
      this.setUnfinishedQueue(state);
      return true;
    },
  };

  // ---- UI 面板 ----
  function createPanel() {
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.top = '40px';
    iframe.style.left = '40px';
    iframe.style.width = '520px';
    iframe.style.height = '340px';
    iframe.style.zIndex = '999999';
    iframe.style.border = '1px solid #a3a3a3';
    iframe.style.borderRadius = '10px';
    iframe.style.background = '#fff';
    iframe.style.overflow = 'hidden';
    iframe.style.boxShadow = '6px 4px 17px 2px #000000';
    iframe.setAttribute('frameborder', '0');
    iframe.setAttribute('id', 'ykt-helper-iframe');
    iframe.setAttribute('allowtransparency', 'true');
    const mountTarget = document.body || document.documentElement;
    if (!mountTarget) {
      throw new Error('面板挂载点不存在');
    }
    mountTarget.appendChild(iframe);

    const doc = iframe.contentDocument || iframe.contentWindow.document;
    doc.open();
    doc.write(`
                  <style>
              /* 全局重置 */
              html, body { overflow: hidden; margin: 0; padding: 0; font-family: "Segoe UI", "PingFang SC", Avenir, Helvetica, Arial, sans-serif; color: #4a4a4a; background: transparent; }

              /* 主容器 */
              .mini-basic {
                position: absolute;
                inset: 0;
                background: #3a7afe;
                color: white;
                height: 100%;
                width: 100%;
                min-height: 42px;
                min-width: 42px;
                border-radius: 10px;
                text-align: center;
                line-height: 1;
                z-index: 1000000;
                cursor: pointer;
                display: none;
                align-items: center;
                justify-content: center;
                font-weight: bold;
                box-shadow: 0 4px 12px rgba(0,0,0,0);
              }
              .mini-basic.show {
                display: flex;
              }

              /* 面板主容器 */
              .panel {
                width: 100%;
                height: 100%;
                background: white;
                border-radius: 10px;
                position: relative;
                overflow: hidden;
              }

              /* 标题栏 */
              .header {
                text-align: center;
                height: 40px;
                background: #f7f7f7;
                color: #000;
                font-size: 18px;
                line-height: 40px;
                border-radius: 10px 10px 0 0;
                border-bottom: 2px solid #eee;
                cursor: move;
                position: relative;
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 0 10px;
              }
              .tools ul {
                margin: 0;
                padding: 0;
                list-style: none;
                display: flex;
                gap: 5px;
              }
              .tools li {
                display: inline-block;
                cursor: pointer;
                font-size: 14px;
                padding: 0 5px;
              }

              /* 内容区 */
              .body {
                font-weight: normal;
                font-size: 13px;
                line-height: 22px;
                height: calc(100% - 85px);
                overflow-y: auto;
                padding: 6px 8px;
                box-sizing: border-box;
              }

              .info {
                margin: 0;
                padding: 0;
                list-style: none;
              }
              .info li {
                margin-bottom: 4px;
                color: #333;
              }

              /* 设置面板 */
              #settings {
                display: none;
                position: absolute;
                top: 40px;
                left: 0;
                width: 100%;
                height: calc(100% - 40px);
                background: white;
                z-index: 99;
                padding: 15px;
                box-sizing: border-box;
                overflow-y: auto;
              }

              /* 表单项 */
              .form-item {
                margin-bottom: 15px;
              }
              .form-item label {
                display: block;
                margin-bottom: 5px;
                font-size: 12px;
                color: #333;
              }
              .form-item input[type="text"],
              .form-item input[type="password"] {
                width: 100%;
                padding: 8px;
                border: 1px solid #ddd;
                border-radius: 4px;
                font-size: 12px;
                box-sizing: border-box;
              }

              /* 复选框标签优化：避免“启用”跑到右边 */
              .form-item .checkbox-label {
                display: flex;
                align-items: center;
                gap: 8px;
                font-size: 12px;
                cursor: pointer;
              }
              .form-item .checkbox-label input[type="checkbox"] {
                margin: 0;
                width: auto;
              }

              /* 底部按钮栏 */
              .footer {
                position: absolute;
                bottom: 0;
                left: 0;
                width: 100%;
                background: #f7f7f7;
                color: #c5c5c5;
                font-size: 13px;
                line-height: 25px;
                border-radius: 0 0 10px 10px;
                border-bottom: 2px solid #eee;
                display: flex;
                justify-content: center;
                align-items: center;
                padding: 6px 0;
                gap: 10px;
              }
              .footer button {
                border: none;
                border-radius: 6px;
                color: white;
                cursor: pointer;
                padding: 6px 12px;
                font-size: 12px;
                transition: all 0.2s ease;
              }
              #btn-start {
                background-color: #1677ff;
              }
              #btn-start:hover {
                background-color: #f6ff00;
                color: black;
              }
              #btn-clear {
                background-color: #ff4d4f;
              }
              #btn-setting {
                background-color: #52c41a;
              }
              #btn-stop {
                background-color: #8c8c8c;
              }
              #btn-reload {
                background-color: #fa8c16;
              }

              /* 设置页底部按钮 */
              .settings-footer {
                text-align: center;
                margin-top: 12px;
                display: flex;
                justify-content: center;
                gap: 10px;
              }
              .settings-footer button {
                padding: 6px 15px;
                font-size: 12px;
                border-radius: 6px;
                border: none;
                cursor: pointer;
              }
              #save_settings {
                background-color: #1677ff;
                color: white;
              }
              #close_settings {
                background-color: #999;
                color: white;
              }
            </style>

            <div class="mini-basic" id="mini-basic">展开</div>
            <div class="panel" id="panel">
              <div class="header" id="header">
                雨课堂刷课助手（增强版）
                <div class='tools'>
                  <ul>
                    <li class='minimality' id="minimality">_</li>
                    <li class='question' id="question">?</li>
                  </ul>
                </div>
              </div>
              <div class="body">
                <div class="form-item" style="margin-bottom:8px;padding-bottom:4px;border-bottom:1px solid #eee;">
                  <label class="checkbox-label" style="font-weight:bold;">
                    <input type="checkbox" id="feature_only_score">
                    只自动刷“计分”项（跳过选学）
                  </label>
                </div>
                <ul class="info" id="info">
                  <li>⭐ <strong>脚本来源：</strong>改自 Niuwh/yuketang-jiaoben（风之子），遵循 GPL-3.0 开源协议</li>
                  <li>🤖 <strong>支持模型：</strong>DeepSeek、Kimi(Moonshot)、通义千问、OpenAI、Claude(Anthropic)</li>
                  <li>📢 <strong>使用必读：</strong>自动答题需先点击<span style="color:green">[AI配置]</span>开启并填入API Key</li>
                  <li>🚀 配置完成后，点击<span style="color:blue">[开始刷课]</span>即可启动视频、PPT 与未完成列表处理</li>
                  <li>⚠️ 仅供学习交流，请遵守学校及平台规定，使用风险自负</li>
                  <hr>
                </ul>
              </div>
              <div id="settings">
                <div class="form-item">
                  <label>API URL:</label>
                  <input type="text" id="ai_url" placeholder="https://api.deepseek.com/chat/completions">
                </div>
                <div class="form-item">
                  <label>API KEY:</label>
                  <input type="password" id="ai_key" placeholder="sk-xxxxxxxx">
                </div>
                <div class="form-item">
                  <label>Model Name:</label>
                  <input type="text" id="ai_model" placeholder="deepseek-chat">
                </div>
                <div class="form-item">
                  <label>API Format:</label>
                  <select id="ai_format" style="width:100%;padding:8px;border:1px solid #ddd;border-radius:4px;font-size:12px;">
                    <option value="openai">OpenAI Format (Chat Completions)</option>
                    <option value="anthropic">Anthropic Format (Messages API)</option>
                  </select>
                </div>
                <div class="form-item">
                  <label>Auth Method:</label>
                  <select id="auth_method" style="width:100%;padding:8px;border:1px solid #ddd;border-radius:4px;font-size:12px;">
                    <option value="bearer">Bearer Token (Authorization: Bearer)</option>
                    <option value="x-api-key">X-API-Key Header</option>
                  </select>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="feature_auto_ai">
                    用 AI 自动作答（作业/题目）
                  </label>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="feature_auto_comment">
                    用批量区图文/讨论自动回复
                  </label>
                </div>
                <div class="settings-footer">
                  <button id="save_settings">保存并关闭</button>
                  <button id="close_settings">取消</button>
                </div>
              </div>
              <div class="footer">
                <button id="btn-setting">AI配置</button>
                <button id="btn-clear">清除缓存</button>
                <button id="btn-start">开始刷课</button>
                <button id="btn-stop">停止刷课</button>
                <button id="btn-reload">重新加载</button>
              </div>
            </div>
    `);
    doc.close();

    const ui = {
      iframe,
      doc,
      panel: doc.getElementById('panel'),
      header: doc.getElementById('header'),
      info: doc.getElementById('info'),
      btnStart: doc.getElementById('btn-start'),
      btnClear: doc.getElementById('btn-clear'),
      btnSetting: doc.getElementById('btn-setting'),
      btnStop: doc.getElementById('btn-stop'),
      btnReload: doc.getElementById('btn-reload'),
      settings: doc.getElementById('settings'),
      saveSettings: doc.getElementById('save_settings'),
      closeSettings: doc.getElementById('close_settings'),
      aiUrlInput: doc.getElementById('ai_url'),
      aiKeyInput: doc.getElementById('ai_key'),
      aiModelInput: doc.getElementById('ai_model'),
      aiFormatSelect: doc.getElementById('ai_format'),
      authMethodSelect: doc.getElementById('auth_method'),
      featureAutoAI: doc.getElementById('feature_auto_ai'),
      featureAutoComment: doc.getElementById('feature_auto_comment'),
      featureOnlyScore: doc.getElementById('feature_only_score'),
      minimality: doc.getElementById('minimality'),
      question: doc.getElementById('question'),
      miniBasic: doc.getElementById('mini-basic')
    };

    let isDragging = false;
    let startX = 0, startY = 0, startLeft = 0, startTop = 0;
    const hostWindow = window.parent || window;
    const onMove = e => {
      if (!isDragging) return;
      const deltaX = e.screenX - startX;
      const deltaY = e.screenY - startY;
      const maxLeft = Math.max(0, hostWindow.innerWidth - iframe.offsetWidth);
      const maxTop = Math.max(0, hostWindow.innerHeight - iframe.offsetHeight);
      iframe.style.left = Math.min(Math.max(0, startLeft + deltaX), maxLeft) + 'px';
      iframe.style.top = Math.min(Math.max(0, startTop + deltaY), maxTop) + 'px';
    };
    const stopDrag = () => {
      if (!isDragging) return;
      isDragging = false;
      iframe.style.transition = '';
      doc.body.style.userSelect = '';
    };
    ui.header.addEventListener('mousedown', e => {
      isDragging = true;
      startX = e.screenX;
      startY = e.screenY;
      startLeft = parseFloat(iframe.style.left) || 0;
      startTop = parseFloat(iframe.style.top) || 0;
      iframe.style.transition = 'none';
      doc.body.style.userSelect = 'none';
      e.preventDefault();
    });
    doc.addEventListener('mousemove', onMove);
    hostWindow.addEventListener('mousemove', onMove);
    doc.addEventListener('mouseup', stopDrag);
    hostWindow.addEventListener('mouseup', stopDrag);
    hostWindow.addEventListener('blur', stopDrag);

    const normalSize = { width: parseFloat(iframe.style.width), height: parseFloat(iframe.style.height) };
    const miniSize = 64;
    let isMinimized = false;
    const enterMini = () => {
      if (isMinimized) return;
      isMinimized = true;
      ui.panel.style.display = 'none';
      ui.miniBasic.classList.add('show');
      iframe.style.width = miniSize + 'px';
      iframe.style.height = miniSize + 'px';
    };
    const exitMini = () => {
      if (!isMinimized) return;
      isMinimized = false;
      ui.panel.style.display = '';
      ui.miniBasic.classList.remove('show');
      iframe.style.width = normalSize.width + 'px';
      iframe.style.height = normalSize.height + 'px';
    };
    ui.minimality.addEventListener('click', enterMini);
    ui.miniBasic.addEventListener('click', exitMini);

    ui.question.addEventListener('click', () => {
      window.parent.alert(
        '雨课堂刷课助手（未完成队列与PPT增强版） v' + Config.version + '\n' +
        '原项目：Niuwh/yuketang-jiaoben（原作者：风之子 niuwh.cn）\n' +
        '二次修改：DANZIPIZI（https://github.com/DANZIPIZI/yuketang-jiaoben-mod）\n' +
        '开源协议：GPL-3.0-only｜仅供学习交流，使用风险自负'
      );
    });

    const log = message => {
      const li = doc.createElement('li');
      li.innerText = message;
      ui.info.appendChild(li);
      if (ui.info.lastElementChild) ui.info.lastElementChild.scrollIntoView({ behavior: 'smooth', block: 'end', inline: 'nearest' });
    };

    const warn = message => {
      const li = doc.createElement('li');
      li.innerText = '⚠️警告：' + message;
      ui.info.appendChild(li);
      if (ui.info.lastElementChild) ui.info.lastElementChild.scrollIntoView({ behavior: 'smooth', block: 'end', inline: 'nearest' });
    };

    const error = message => {
      const li = doc.createElement('li');
      li.innerText = '🚨报错：' + message;
      ui.info.appendChild(li);
      if (ui.info.lastElementChild) ui.info.lastElementChild.scrollIntoView({ behavior: 'smooth', block: 'end', inline: 'nearest' });
    };

    const defaultAI = { url: 'https://api.deepseek.com/chat/completions', key: 'sk-xxxxxxx', model: 'deepseek-chat', apiFormat: 'openai', authMethod: 'bearer' };
    const loadAIConf = () => {
      const saved = Store.getAIConf();
      ui.aiUrlInput.value = saved.url || defaultAI.url;
      ui.aiKeyInput.value = saved.key || defaultAI.key;
      ui.aiModelInput.value = saved.model || defaultAI.model;
      ui.aiFormatSelect.value = saved.apiFormat || defaultAI.apiFormat;
      ui.authMethodSelect.value = saved.authMethod || defaultAI.authMethod;
    };
    const loadFeatureConf = () => {
      const saved = Store.getFeatureConf();
      ui.featureAutoAI.checked = saved.autoAI;
      ui.featureAutoComment.checked = saved.autoComment;
      ui.featureOnlyScore.checked = saved.onlyScore;
    };
    loadAIConf();
    loadFeatureConf();
    ui.featureOnlyScore.addEventListener('change', () => {
      Store.setFeatureConf({
        autoAI: ui.featureAutoAI.checked,
        autoComment: ui.featureAutoComment.checked,
        onlyScore: ui.featureOnlyScore.checked
      });
      log(ui.featureOnlyScore.checked
        ? '✅ 已开启：未完成列表只处理“计分”项，选学项会跳过'
        : '已关闭“只刷计分项”：选学和计分项都会处理');
    });
    ui.btnSetting.onclick = () => {
      loadAIConf();
      loadFeatureConf();
      ui.settings.style.display = 'block';
    };
    ui.closeSettings.onclick = () => {
      ui.settings.style.display = 'none';
    };
    ui.saveSettings.onclick = () => {
      const conf = {
        url: ui.aiUrlInput.value.trim(),
        key: ui.aiKeyInput.value.trim(),
        model: ui.aiModelInput.value.trim(),
        apiFormat: ui.aiFormatSelect.value,
        authMethod: ui.authMethodSelect.value
      };
      Store.setAIConf(conf);
      const featureConf = {
        autoAI: ui.featureAutoAI.checked,
        autoComment: ui.featureAutoComment.checked,
        onlyScore: ui.featureOnlyScore.checked
      };
      Store.setFeatureConf(featureConf);
      ui.settings.style.display = 'none';
      log('✅ AI 配置已保存');
    };

    ui.btnClear.onclick = () => {
      Utils.stopAllInstances();
      running = false;
      Store.removeProgress(window.parent.location.href);
      localStorage.removeItem(Config.storageKeys.proClassCount);
      Store.clearPendingAutoStart();
      Store.clearUnfinishedQueue();
      Store.setQueueTabResume(false);
      Store.setUserArmed(false);
      ui.btnStart.innerText = '已停止，刷新后可重开';
      log('已停止并清除当前课程的刷课进度缓存');
    };

    // 停止刷课：清除自动恢复标记后刷新页面，刷新后脚本回到空闲状态（进度缓存保留）
    ui.btnStop.onclick = () => {
      Utils.stopAllInstances();
      Store.clearPendingAutoStart();
      Store.clearUnfinishedQueue();
      Store.setQueueTabResume(false);
      Store.setUserArmed(false);
      log('已停止刷课，页面即将刷新');
      window.parent.location.reload();
    };

    // 重新加载：只刷新页面；已手动开始且仍在运行才继续，已停止时不会自行恢复
    ui.btnReload.onclick = () => {
      StopGate.reset();
      if (Store.hasUserArmed()) Store.setPendingAutoStart(Utils.getCurrentClassroomId());
      log(Store.hasUserArmed() ? '正在重新加载脚本，继续当前已授权的任务...' : '正在重新加载页面（当前未开始，不会自动刷课）...');
      window.parent.location.reload();
    };

    let startHandler = null;
    let running = false;
    const invokeStart = (userInitiated = false) => {
      if (running) {
        log('已在刷课中，忽略重复启动');
        return;
      }
      if (userInitiated) Store.setUserArmed(true);
      StopGate.reset();
      running = true;
      log('启动中...');
      ui.btnStart.innerText = '刷课中...';
      startHandler && startHandler();
    };

    // 后面赋值给panel
    return {
      ...ui,
      log,
      warn,
      error,
      setStartHandler(fn) {
        startHandler = fn;
        ui.btnStart.onclick = () => invokeStart(true);
      },
      start() {
        invokeStart(false);
      },
      resetStartButton(text = '开始刷课') {
        ui.btnStart.innerText = text;
        if (text !== '刷课中...') running = false;
      }
    };
  }

  // ---- 播放器工具 ----
  const Player = {
    lastFastCompletion: false,
    isNearEnd(media, threshold = 1) {
      if (!media) return false;
      const duration = Number(media.duration || 0);
      const currentTime = Number(media.currentTime || 0);
      return Number.isFinite(duration) && duration > 1 && currentTime > 0 && duration - currentTime <= threshold;
    },
    applySpeed() {
      const rate = Config.playbackRate;
      const speedBtn = document.querySelector('xt-speedlist xt-button') || document.getElementsByTagName('xt-speedlist')[0]?.firstElementChild?.firstElementChild;
      const speedWrap = document.getElementsByTagName('xt-speedbutton')[0];
      if (speedBtn && speedWrap) {
        speedBtn.setAttribute('data-speed', rate);
        speedBtn.setAttribute('keyt', `${rate}.00`);
        speedBtn.innerText = `${rate}.00X`;
        const mousemove = document.createEvent('MouseEvent');
        mousemove.initMouseEvent('mousemove', true, true, unsafeWindow, 0, 10, 10, 10, 10, 0, 0, 0, 0, 0, null);
        speedWrap.dispatchEvent(mousemove);
        speedBtn.click();
      } else if (document.querySelector('video')) {
        document.querySelector('video').playbackRate = rate;
      }
    },
    mute() {
      const muteBtn = document.querySelector('#video-box > div > xt-wrap > xt-controls > xt-inner > xt-volumebutton > xt-icon');
      if (muteBtn) muteBtn.click();
      const video = document.querySelector('video');
      if (video) video.volume = 0;
    },
    applyMediaDefault(media) {
      if (!media) return;
      media.play();
      media.volume = 0;
      media.playbackRate = Config.playbackRate;
    },
    observePause(video, shouldResume = () => true) {
      if (!video) return () => { };
      const canResume = () => shouldResume() && !video.ended && !this.isNearEnd(video);
      // 自动播放
      const playVideo = () => {
        if (!canResume()) return;
        video.play().catch(e => {
          if (!canResume()) return;
          console.warn('自动播放失败:', e);
          setTimeout(playVideo, 3000);
        });
      };
      playVideo();
      // 直接监听 pause 事件，不依赖播放器 UI 元素
      const onPause = () => { if (canResume()) playVideo(); };
      video.addEventListener('pause', onPause);
      // 定时兜底：防止 pause 事件被拦截
      const timer = setInterval(() => { if (video.paused && canResume()) playVideo(); }, 5000);
      // 播放器 UI 观察：按钮被点击暂停时 tip 变为「播放」
      const target = document.getElementsByClassName('play-btn-tip')[0];
      let observer = null;
      if (target) {
        observer = new MutationObserver(list => {
          for (const mutation of list) {
            if (mutation.type === 'childList' && target.innerText === '播放' && canResume()) {
              video.play();
            }
          }
        });
        observer.observe(target, { childList: true });
      }
      return () => {
        video.removeEventListener('pause', onPause);
        clearInterval(timer);
        if (observer) observer.disconnect();
      };
    },
    waitForEnd(media, timeout = 0) {
      return new Promise(resolve => {
        if (!media) return resolve();
        if (media.ended) return resolve();
        let timer;
        const onEnded = () => {
          clearTimeout(timer);
          resolve();
        };
        media.addEventListener('ended', onEnded, { once: true });
        if (timeout > 0) {
          timer = setTimeout(() => {
            media.removeEventListener('ended', onEnded);
            resolve();
          }, timeout);
        }
      });
    }
  };

  // ---- 课件（PPT）翻阅 ----
  const Courseware = {
    lastNativeReportAcknowledged: false,
    lastPlayFailure: '',
    lastPlaybackHadEmbeddedMedia: false,
    pptRouteTypePattern: /^(?:ppt|pptx?|kejian|courseware|slides?)$/i,
    entryTextPattern: /查看课件|进入课件|学习课件|继续学习课件|开始阅读|打开课件|查看PPT|查看幻灯片/i,
    viewerSelector: [
      '.swiper-container', '.swiper', '.pptSwiper', '.pptThumbsSwiper',
      '.ppt-container', '.ppt-viewer', '.courseware-viewer', '.document-viewer',
      '.preview-container', '[class*="ppt-viewer"]', '[class*="courseware-viewer"]',
      '[class*="slide-container"]', '[class*="page-container"]'
    ].join(','),
    strongViewerSelector: [
      '.ppt-container', '.ppt-viewer', '.pptSwiper', '.pptThumbsSwiper',
      '.courseware-viewer', '.ppt-outline', '.ppt-page-list', '.ppt-slide-list',
      '[class*="ppt-slide"]', '[class*="courseware-viewer"]', '[class*="ppt-viewer"]'
    ].join(','),

    isPptRouteType(type = '') {
      return this.pptRouteTypePattern.test(String(type).trim());
    },
    getRoots(base = document) {
      const roots = [];
      const walk = (doc, depth) => {
        if (!doc || depth > 4 || roots.includes(doc)) return;
        roots.push(doc);
        let frames = [];
        try {
          frames = [...doc.querySelectorAll('iframe')];
        } catch (_) {
          return;
        }
        for (const frame of frames) {
          if (frame.id === 'ykt-helper-iframe') continue;
          try {
            const child = frame.contentDocument;
            if (child?.body) walk(child, depth + 1);
          } catch (_) {
            // 跨域 iframe 无法访问，跳过
          }
        }
      };
      walk(base, 0);
      return roots;
    },
    classNameOf(element) {
      const cls = element?.className;
      return typeof cls === 'string' ? cls : String(cls?.baseVal || '');
    },
    normalizeText(element) {
      const text = String(element?.innerText ?? element?.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (text) return text;
      return String(element?.getAttribute?.('aria-label') || element?.getAttribute?.('title') || '')
        .replace(/\s+/g, ' ').trim();
    },
    isRendered(element) {
      if (!element || element.nodeType !== 1 || element.isConnected === false) return false;
      const rect = element.getBoundingClientRect?.();
      if (!rect || rect.width <= 0 || rect.height <= 0) return false;
      const view = element.ownerDocument?.defaultView || window;
      const style = view.getComputedStyle?.(element);
      return !style || (style.display !== 'none' && style.visibility !== 'hidden');
    },
    isDisabled(element) {
      if (!element) return true;
      const cls = this.classNameOf(element);
      return Boolean(
        element.disabled
        || element.getAttribute?.('aria-disabled') === 'true'
        || /\b(?:disabled|is-disabled|swiper-button-disabled)\b/i.test(cls)
      );
    },
    isDuplicateSlide(element) {
      return this.classNameOf(element).includes('swiper-slide-duplicate');
    },
    getWrapperSlides(wrapper) {
      if (!wrapper) return [];
      const seenIndexes = new Set();
      return [...wrapper.children].filter(element => {
        if (element.nodeType !== 1 || this.isDuplicateSlide(element)) return false;
        const index = element.getAttribute?.('data-swiper-slide-index');
        if (index === null || index === undefined || index === '') return true;
        if (seenIndexes.has(index)) return false;
        seenIndexes.add(index);
        return true;
      });
    },
    findSlides(roots = this.getRoots()) {
      const usable = element => this.isRendered(element) && !element.closest?.('#ykt-helper-iframe');

      // 优先点击缩略图栏里的页节点，避免直接点主画布上的非当前页无效
      const thumbWrapperSelector = [
        '.pptThumbsSwiper .swiper-wrapper', '.ppt-thumbs-swiper .swiper-wrapper',
        '[class*="Thumb"][class*="swiper"] .swiper-wrapper'
      ].join(',');
      for (const root of roots) {
        let wrappers = [];
        try {
          wrappers = [...root.querySelectorAll(thumbWrapperSelector)];
        } catch (_) { }
        for (const wrapper of wrappers) {
          const slides = this.getWrapperSlides(wrapper);
          if (slides.length && slides.some(usable)) return slides;
        }
      }

      const listSelectors = [
        '.ppt-outline li', '.ppt-page-list li', '.ppt-slide-list li',
        '.slide-list li', '.thumb-list li', '.thumbnail-list li', '.page-list li',
        '.ppt-outline [role="button"]', '.ppt-page-list [role="button"]'
      ];
      for (const selector of listSelectors) {
        for (const root of roots) {
          let nodes = [];
          try {
            nodes = [...root.querySelectorAll(selector)].filter(usable);
          } catch (_) { }
          if (nodes.length) return nodes;
        }
      }

      // 兼容只有主 Swiper 的旧版：排除 loop 克隆页，取平均面积最大的轮播区
      const candidates = [];
      for (const root of roots) {
        let wrappers = [];
        try {
          wrappers = [...root.querySelectorAll('.swiper-wrapper')];
        } catch (_) { }
        for (const wrapper of wrappers) {
          if (wrapper.closest?.('#ykt-helper-iframe, .pptThumbsSwiper, .ppt-thumbs-swiper')) continue;
          const slides = this.getWrapperSlides(wrapper);
          if (!slides.length) continue;
          const avgArea = slides.reduce((sum, element) => {
            const rect = element.getBoundingClientRect();
            return sum + rect.width * rect.height;
          }, 0) / slides.length;
          candidates.push({ slides, avgArea });
        }
      }
      if (!candidates.length) return [];
      candidates.sort((a, b) => b.avgArea - a.avgArea);
      return candidates[0].slides;
    },
    findEntryButton(roots = this.getRoots()) {
      const explicit = '.ppt_img_box .check, .ppt_img_box button, .ppt_img_box [role="button"], p.check';
      for (const root of roots) {
        let nodes = [];
        try {
          nodes = [...root.querySelectorAll(explicit)];
        } catch (_) { continue; }
        for (const node of nodes) {
          if (!this.isRendered(node) || this.isDisabled(node)) continue;
          if (this.entryTextPattern.test(this.normalizeText(node))) return node;
        }
      }
      const generic = 'button, a, [role="button"], .el-button';
      for (const root of roots) {
        let nodes = [];
        try {
          nodes = [...root.querySelectorAll(generic)];
        } catch (_) { continue; }
        for (const node of nodes) {
          if (!this.isRendered(node) || this.isDisabled(node) || node.closest?.('.ppt_img_box')) continue;
          const text = this.normalizeText(node);
          if (text && text.length <= 24 && this.entryTextPattern.test(text)) return node;
        }
      }
      return null;
    },
    isPptContext(hint = '', roots = this.getRoots()) {
      if (/ppt|powerpoint|幻灯片/i.test(String(hint))) return true;
      if (/\/ppt(?:\/|$)/i.test(location.pathname)) return true;
      if (roots.some(root => root.querySelector(this.strongViewerSelector))) return true;
      if (this.findEntryButton(roots)) return true;
      const hasSwiper = roots.some(root => {
        try {
          return [...root.querySelectorAll('.swiper-wrapper')].some(wrapper => this.getWrapperSlides(wrapper).length > 0);
        } catch (_) {
          return false;
        }
      });
      const hasVideoBox = roots.some(root => root.querySelector('.video-box'));
      return hasSwiper && !hasVideoBox;
    },
    getPagePosition(roots = this.getRoots()) {
      for (const root of roots) {
        try {
          const bullets = [...root.querySelectorAll('.swiper-pagination-bullet')];
          if (bullets.length > 1) {
            const activeIndex = bullets.findIndex(item => /\bswiper-pagination-bullet-active\b/.test(this.classNameOf(item)));
            if (activeIndex >= 0) return { current: activeIndex + 1, total: bullets.length };
          }
          const patterns = [
            /(?:第\s*)?(\d{1,4})\s*(?:\/|／|页\s*\/|页，共)\s*(\d{1,4})/,
            /当前\s*(\d{1,4})\s*页[^\d]+共\s*(\d{1,4})\s*页/,
            /学习进度\s*[:：]?\s*(\d{1,4})\s*[\/／]\s*(\d{1,4})/
          ];
          const parse = source => {
            const text = String(source || '');
            for (const pattern of patterns) {
              const match = text.match(pattern);
              const current = Number(match?.[1] || 0);
              const total = Number(match?.[2] || 0);
              if (current > 0 && total >= current && total <= 9999) return { current, total };
            }
            return null;
          };
          const indicator = root.querySelector('.ppt-page-number, .page-indicator, .swiper-pagination-fraction');
          const fromIndicator = parse(indicator?.innerText || indicator?.textContent || '');
          if (fromIndicator) return fromIndicator;
          for (const node of root.querySelectorAll('.ppt-container, .ppt-viewer, .pptSwiper, .courseware-viewer, .swiper-container, .document-viewer')) {
            if (!this.isRendered(node)) continue;
            const fromViewer = parse(node.innerText || node.textContent || '');
            if (fromViewer) return fromViewer;
          }
        } catch (_) { }
      }
      return null;
    },
    findNextButton(roots = this.getRoots()) {
      const explicit = '.swiper-button-next, .ppt-next, .next-page, .page-next, .btn-next-slide, [data-action="next-page"]';
      for (const root of roots) {
        let nodes = [];
        try {
          nodes = [...root.querySelectorAll(explicit)];
        } catch (_) { continue; }
        for (const node of nodes) {
          if (!this.isRendered(node) || this.isDisabled(node)) continue;
          const cls = this.classNameOf(node);
          if (cls.split(/\s+/).includes('btn-next')) continue;
          if (cls.includes('swiper-button-next') || node.closest?.(this.viewerSelector)) return node;
        }
      }
      const generic = 'button, a, [role="button"], .el-button, .ant-btn';
      for (const root of roots) {
        let nodes = [];
        try {
          nodes = [...root.querySelectorAll(generic)];
        } catch (_) { continue; }
        for (const node of nodes) {
          if (!this.isRendered(node) || this.isDisabled(node) || node.closest?.('.btn-next')) continue;
          if (!node.closest?.(this.viewerSelector)) continue;
          const cls = this.classNameOf(node);
          const label = this.normalizeText(node);
          const aria = String(node.getAttribute?.('aria-label') || node.getAttribute?.('title') || '').replace(/\s+/g, '');
          if (
            /^(?:下一页|下一张|下一屏|下页|next)(?:[（(].*)?$/i.test(label)
            || /下一页|下一张/.test(aria)
            || /swiper-button-next|next-page|page-next|btn-next-slide/i.test(cls)
          ) return node;
        }
      }
      return null;
    },
    snapshot(roots = this.getRoots()) {
      const position = this.getPagePosition(roots);
      const parts = [];
      for (const root of roots) {
        try {
          let active = null;
          const activeSelectors = [
            '.pptSwiper .swiper-slide-active', '.pptSwiper .swiper-slide-duplicate-active',
            '.swiper-slide-active', '.ppt-page.active', '.ppt-slide.active',
            '.slide-page.active', '[class*="page-item"][class*="active"]', '[aria-current="page"]'
          ];
          for (const selector of activeSelectors) {
            active = root.querySelector(selector);
            if (active) break;
          }
          const image = active?.querySelector('img, canvas, video');
          const wrapper = root.querySelector('.swiper-wrapper');
          parts.push([
            position ? `${position.current}/${position.total}` : '',
            active ? [
              active.getAttribute?.('data-index') || active.getAttribute?.('data-page') || '',
              active.getAttribute?.('aria-label') || '',
              image?.currentSrc || image?.src || '',
              this.normalizeText(active).slice(0, 80),
              this.classNameOf(active)
            ].join(':') : '',
            wrapper?.getAttribute?.('style') || ''
          ].join('|'));
        } catch (_) { }
      }
      return parts.join('::');
    },
    getMainSlideState(roots = this.getRoots()) {
      for (const root of roots) {
        let main = null;
        try {
          main = root.querySelector('.pptSwiper');
        } catch (_) { }
        if (!main) continue;
        const active = main.querySelector('.swiper-slide-active, .swiper-slide-duplicate-active');
        if (!active?.parentElement) continue;
        const index = [...active.parentElement.children].indexOf(active);
        if (index >= 0) return { index, total: active.parentElement.children.length, active };
      }
      return null;
    },
    getSlideUnreadFlag(slide) {
      const flag = slide?.querySelector?.('.flag.noRead, .flag');
      if (!flag) return null;
      return { element: flag, unread: flag.classList.contains('noRead') };
    },
    hasEmbeddedMedia(slide) {
      if (!slide) return false;
      return Boolean(slide.querySelector('.video-box, [class*="video-box"], [class*="videoBox"], video, audio'));
    },
    countUnreadSlides(roots = this.getRoots()) {
      let count = 0;
      for (const root of roots) {
        try {
          count += root.querySelectorAll('.pptThumbsSwiper .flag.noRead').length;
        } catch (_) { }
      }
      return count;
    },
    isSlideActive(slide, index, roots = this.getRoots()) {
      const main = this.getMainSlideState(roots);
      if (main) return main.index === index;
      if (!slide) return false;
      const cls = this.classNameOf(slide);
      if (/\b(active|is-active|current|swiper-slide-active|swiper-slide-duplicate-active)\b/i.test(cls)) return true;
      if (slide.getAttribute?.('aria-current') === 'page') return true;
      return Boolean(slide.querySelector?.('.thumb-swiper-slide-active'));
    },
    dispatchSlideClick(element) {
      if (!element) return false;
      const view = element.ownerDocument?.defaultView || window;
      for (const type of ['mouseover', 'mousemove', 'mousedown', 'mouseup']) {
        try {
          element.dispatchEvent(new view.MouseEvent(type, { bubbles: true, cancelable: true, view }));
        } catch (_) { }
      }
      try {
        element.click();
        return true;
      } catch (_) {
        return false;
      }
    },
    async waitForSlideActivated(index, beforeSnapshot, timeout = 3000) {
      const started = Date.now();
      while (!StopGate.isStopped() && Date.now() - started < timeout) {
        const roots = this.getRoots();
        const main = this.getMainSlideState(roots);
        if (main) {
          if (main.index === index) return true;
        } else {
          const slides = this.findSlides(roots);
          if (this.isSlideActive(slides[index], index, roots)) return true;
          if (beforeSnapshot && this.snapshot(roots) !== beforeSnapshot) return true;
        }
        await Utils.sleep(100);
      }
      return false;
    },
    async waitForLocalRead(index, wasUnread) {
      if (!wasUnread) return true;
      // 正常 1.5 秒已超过前端 1 秒阈值；只有仍未清除 Unread 标记时才额外等待，避免假完成
      const extraDeadline = Date.now() + 2000;
      while (!StopGate.isStopped() && Date.now() < extraDeadline) {
        const slides = this.findSlides(this.getRoots());
        const flag = this.getSlideUnreadFlag(slides[index]);
        if (!flag || !flag.unread) return true;
        await Utils.sleep(100);
      }
      return false;
    },
    async finish(panel) {
      this.lastNativeReportAcknowledged = false;
      if (StopGate.isStopped()) return false;
      const roots = this.getRoots();
      let wrapper = null;
      for (const root of roots) {
        try {
          wrapper = root.querySelector('.studentCoursewarePPT__component');
        } catch (_) { }
        if (wrapper) break;
      }
      // 不是带“未读上报”的 studentCards PPT 组件：沿用原逻辑，由调用方等待平台同步
      if (!wrapper) return true;

      let back = [...wrapper.querySelectorAll('.ppt-return')].find(element => this.isRendered(element));
      if (!back) {
        back = [...wrapper.querySelectorAll('.layout-header .button, .layout-header span')]
          .find(element => this.isRendered(element) && /返回|学习数据/.test(this.normalizeText(element)));
      }
      const beforePath = location.pathname;
      panel?.log('全部页面已读取，正在通过课件自带“返回”触发平台进度上报...');
      if (back) {
        this.dispatchSlideClick(back);
      } else {
        let vm = wrapper.__vue__;
        let called = false;
        while (vm) {
          if (typeof vm.closePPTDialog === 'function') {
            vm.closePPTDialog();
            called = true;
            break;
          }
          vm = vm.$parent;
        }
        if (!called) {
          panel?.warn('未找到课件进度上报入口，未按完成处理');
          return false;
        }
      }

      const deadline = Date.now() + 15000;
      while (!StopGate.isStopped() && Date.now() < deadline) {
        const stillThere = document.querySelector('.studentCoursewarePPT__component');
        if (!stillThere || location.pathname !== beforePath) {
          this.lastNativeReportAcknowledged = true;
          panel?.log('✅ 平台已确认全部页面阅读完成并正常退出课件');
          return true;
        }
        const dialog = [...document.querySelectorAll('.el-dialog.prepareDialog, .prepareDialog')]
          .find(element => this.isRendered(element));
        if (dialog) {
          panel?.warn(`平台仍提示有未读页，未按完成处理：${this.normalizeText(dialog).slice(0, 100)}`);
          const continueButton = [...dialog.querySelectorAll('.el-button--primary, button')]
            .find(element => this.isRendered(element) && !this.isDisabled(element) && /继续|阅读|知道了|确定/.test(this.normalizeText(element)));
          if (continueButton) this.dispatchSlideClick(continueButton);
          return false;
        }
        await Utils.sleep(150);
      }
      if (StopGate.isStopped()) return false;
      panel?.warn('等待平台确认课件阅读进度超时，未按完成处理');
      return false;
    },
    async play(className, panel) {
      const title = className || '课件';
      this.lastPlayFailure = '';
      this.lastPlaybackHadEmbeddedMedia = false;
      let deferredMediaPages = 0;
      const interval = Math.max(0, Number(Config.pptInterval) || 0);
      const dwellText = (interval / 1000).toFixed(1);
      let roots = this.getRoots();
      let slides = this.findSlides(roots);

      // 课件页可能异步渲染，先等入口或幻灯片出现
      if (!slides.length && !this.findEntryButton(roots)) {
        await Utils.poll(
          () => {
            const current = this.getRoots();
            return this.findSlides(current).length > 0
              || Boolean(this.findEntryButton(current))
              || Boolean(this.findNextButton(current));
          },
          { interval: 300, timeout: 10000 }
        );
        roots = this.getRoots();
        slides = this.findSlides(roots);
      }
      if (StopGate.isStopped()) return false;

      if (!slides.length) {
        const entry = this.findEntryButton(roots);
        if (entry) {
          panel?.log('检测到课件入口，正在打开...');
          entry.click();
          await Utils.sleep(500);
          if (StopGate.isStopped()) return false;
          await Utils.poll(
            () => this.findSlides(this.getRoots()).length > 0 || Boolean(this.findNextButton(this.getRoots())),
            { interval: 300, timeout: 10000 }
          );
          roots = this.getRoots();
          slides = this.findSlides(roots);
        }
      }
      if (StopGate.isStopped()) return false;

      if (slides.length) {
        this.lastNativeReportAcknowledged = false;
        const initialFlags = slides.map(slide => this.getSlideUnreadFlag(slide));
        const hasReadFlags = initialFlags.some(flag => flag !== null);
        const mainState = this.getMainSlideState(roots);
        const observable = Boolean(mainState) || slides.some((slide, index) => this.isSlideActive(slide, index, roots));
        const total = slides.length;
        let readPages = 0;
        let skippedReadPages = 0;
        panel?.log(`开始阅读 PPT：${title}，共 ${total} 页，每页至少停留 ${dwellText} 秒${hasReadFlags ? '（已读页跳过）' : ''}`);
        for (let i = 0; i < total; i++) {
          if (StopGate.isStopped()) return false;
          roots = this.getRoots();
          slides = this.findSlides(roots);
          let slide = slides[i];
          if (!slide) continue;

          const readFlag = this.getSlideUnreadFlag(slide);
          if (readFlag && !readFlag.unread) {
            skippedReadPages++;
            panel?.log(`${title}：第 ${i + 1}/${total} 页已读，跳过`);
            continue;
          }
          const wasUnread = Boolean(readFlag?.unread);
          const alreadyActive = this.isSlideActive(slide, i, roots);

          try {
            slide.scrollIntoView?.({ block: 'nearest' });
          } catch (_) { }
          if (!observable) {
            // 无法读取当前页状态的旧式查看器：保留兼容点击，但后续仍要通过平台列表确认
            this.dispatchSlideClick(slide);
          } else if (!alreadyActive) {
            const before = this.snapshot(roots);
            this.dispatchSlideClick(slide);
            const activated = await this.waitForSlideActivated(i, before);
            if (StopGate.isStopped()) return false;
            if (!activated) {
              panel?.warn(`${title}：第 ${i + 1}/${total} 页点击后画面未切换，停止翻阅以免把未读误判为完成`);
              this.lastPlayFailure = 'unverified';
              return false;
            }
          }

          panel?.log(`${title}：正在阅读第 ${i + 1}/${total} 页，停留 ${dwellText} 秒`);
          await Utils.sleep(interval);
          if (StopGate.isStopped()) return false;
          // 只有页面真正激活并累计够阅读时长、前端清除了 noRead 标记，才计为已读
          let locallyRead = true;
          let activeSlide = null;
          if (wasUnread) {
            activeSlide = this.getMainSlideState(this.getRoots())?.active || null;
            // 内嵌视频页不靠停留计时清除未读，不能在这里白等或提前判失败
            locallyRead = this.hasEmbeddedMedia(activeSlide)
              ? false
              : await this.waitForLocalRead(i, true);
          }
          if (!locallyRead) {
            // 内嵌视频页的 noRead 只有视频真正看完后才会由 video_view 事件清除；
            // 保持最初脚本的顺序：先翻完所有页，再播放内嵌视频，最后统一上报，不能在这里提前判失败
            if (wasUnread && this.hasEmbeddedMedia(activeSlide)) {
              deferredMediaPages++;
              this.lastPlaybackHadEmbeddedMedia = true;
              panel?.log(`${title}：第 ${i + 1}/${total} 页含内嵌视频，先继续翻页，稍后播放视频后再核验已读`);
              continue;
            }
            panel?.warn(`${title}：第 ${i + 1}/${total} 页停留后仍显示未读，未确认成功`);
            this.lastPlayFailure = 'unverified';
            return false;
          }
          readPages++;
          if (wasUnread) panel?.log(`${title}：第 ${i + 1}/${total} 页已读`);
        }
        if (StopGate.isStopped()) return false;
        if (deferredMediaPages > 0) {
          panel?.log(`${title}：PPT 翻阅完成，其中 ${deferredMediaPages} 页含内嵌视频待播放`);
        } else if (hasReadFlags) {
          panel?.log(`${title}：全部未读页已读完（本次阅读 ${readPages} 页，跳过已读 ${skippedReadPages} 页）`);
        } else {
          panel?.log(`${title}：PPT 翻阅完毕，共 ${total} 页`);
        }
        return true;
      }

      let next = this.findNextButton(roots);
      if (!next) {
        panel?.log('未识别到可翻阅的 PPT 页面（未找到页缩略图或下一页按钮）');
        this.lastPlayFailure = 'not-found';
        return false;
      }

      // 没有可枚举的页节点时，沿课件自身的「下一页」逐页翻阅
      panel?.log(`开始翻阅 PPT：${title}，每页停留 ${dwellText} 秒`);
      let pages = 0;
      for (let guard = 0; guard < 300; guard++) {
        if (StopGate.isStopped()) return false;
        roots = this.getRoots();
        const position = this.getPagePosition(roots);
        const currentPage = position?.current || pages + 1;
        panel?.log(`${title}：第 ${currentPage}${position ? `/${position.total}` : ''} 页，停留 ${dwellText} 秒`);
        await Utils.sleep(interval);
        if (StopGate.isStopped()) return false;
        pages++;
        roots = this.getRoots();
        const latestPosition = this.getPagePosition(roots);
        if (latestPosition && latestPosition.current >= latestPosition.total) break;
        next = this.findNextButton(roots);
        if (!next || this.isDisabled(next)) break;
        const before = this.snapshot(roots);
        try {
          next.click();
        } catch (_) {
          break;
        }
        const changed = await Utils.poll(
          () => this.snapshot(this.getRoots()) !== before,
          { interval: 150, timeout: 3000 }
        );
        if (StopGate.isStopped()) return false;
        if (!changed) {
          panel?.log('点击下一页后页面未变化，停止翻阅');
          break;
        }
      }
      if (StopGate.isStopped()) return false;
      panel?.log(`${title}：PPT 翻阅完毕，共 ${pages} 页`);
      return pages > 0;
    },
    async waitVideo(panel) {
      const deadline = await Utils.getDDL();
      const start = Date.now();
      let boundVideo = null;
      let stopObserve = () => { };
      let reopenAttempts = 0;
      try {
        while (!StopGate.isStopped() && Date.now() - start < deadline) {
          Utils.dismissPopups();
          const video = document.querySelector('video');
          const display = document.querySelector('.xt_video_player_current_time_display');
          if (!video) {
            // 播放器被关闭或视频元素被销毁，重新打开视频框
            const videoBox = document.querySelector('.video-box');
            if (videoBox && !this.normalizeText(videoBox).includes('已完成')) {
              panel?.log('播放器被关闭，正在重新打开');
              videoBox.click();
              boundVideo = null;
            }
            reopenAttempts++;
            if (reopenAttempts >= 4) {
              panel?.log('播放器恢复失败，刷新页面重试');
              location.reload();
              return false;
            }
            await Utils.sleep(2000);
            continue;
          }
          reopenAttempts = 0;
          if (!display) {
            // 播放器加载中，等待渲染
            await Utils.sleep(800);
            continue;
          }
          if (video !== boundVideo) {
            stopObserve();
            Player.applySpeed();
            Player.mute();
            boundVideo = video;
            stopObserve = Player.observePause(video);
          }
          const times = display.innerText || '';
          const [nowTime, totalTime] = times.split(' / ');
          if (nowTime && totalTime && nowTime === totalTime) return true;
          await Utils.sleep(800);
        }
        return false;
      } finally {
        stopObserve();
      }
    },
    async playVideos(panel) {
      const boxes = this.getRoots().flatMap(root => [...root.querySelectorAll('.video-box')]);
      if (!boxes.length) return true;
      panel?.log('PPT 中有视频，继续播放');
      let allDone = true;
      for (let i = 0; i < boxes.length; i++) {
        if (StopGate.isStopped()) return false;
        const box = boxes[i];
        const holder = box.closest?.('.pptimg') || box;
        const holderText = this.normalizeText(holder);
        const watchProcess = holder.querySelector?.('.watch_process');
        const completed = watchProcess?.classList.contains('complete')
          || /已完成|已看完|已学完|100\s*[%％]/.test(holderText);
        if (completed) {
          panel?.log(`第 ${i + 1} 个视频已完成，跳过`);
          continue;
        }
        const unreadBefore = this.countUnreadSlides();
        try {
          box.click();
        } catch (_) { }
        await Utils.sleep(2000);
        if (StopGate.isStopped()) return false;
        const ok = await this.waitVideo(panel);
        if (!ok) {
          allDone = false;
          continue;
        }
        // 内嵌视频播完后平台通过 video_view 清除所在页的未读标记；给该事件留出处理时间
        if (unreadBefore > 0) {
          const cleared = await Utils.poll(
            () => this.countUnreadSlides() < unreadBefore,
            { interval: 300, timeout: 10000 }
          );
          if (StopGate.isStopped()) return false;
          if (!cleared) {
            panel?.warn(`第 ${i + 1} 个内嵌视频已播放，但页面的未读标记尚未清除`);
            allDone = false;
          } else {
            panel?.log(`第 ${i + 1} 个内嵌视频已读完，页面已读标记已更新`);
          }
        }
      }
      return allDone;
    }
  };

  // ---- ai-workspace 路由工具 ----
  const AiWorkspace = {
    normalizeText(text) {
      return String(text || '').replace(/\s+/g, ' ').trim();
    },
    isVisibleElement(element) {
      if (!element || element.nodeType !== 1) return false;
      const view = element.ownerDocument?.defaultView || window;
      const style = view.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== 'none'
        && style.visibility !== 'hidden'
        && rect.width > 0
        && rect.height > 0;
    },
    getRoute() {
      const match = location.pathname.match(/^\/ai-workspace\/lms-graph\/([^/]+)\/([^/]+)\/([^/?#]+)/);
      if (!match) return null;
      const [, classroomId, type, leafId] = match;
      const query = new URLSearchParams(location.search);
      return {
        classroomId,
        type,
        leafId,
        nodeId: query.get('node_id') || ''
      };
    },
    getMediaCandidates() {
      const candidates = [];
      for (const root of Courseware.getRoots()) {
        let medias = [];
        try {
          medias = [...root.querySelectorAll('video, audio')];
        } catch (_) {
          continue;
        }
        for (const media of medias) {
          if (!media || typeof media.play !== 'function') continue;
          const rect = media.getBoundingClientRect?.() || { width: 0, height: 0 };
          const isVisible = rect.width > 0 && rect.height > 0;
          if (isVisible || media.tagName.toLowerCase() === 'audio') candidates.push(media);
        }
      }
      return candidates;
    },
    getMedia() {
      const candidates = this.getMediaCandidates();
      if (!candidates.length) {
        for (const root of Courseware.getRoots()) {
          const media = root.querySelector('video') || root.querySelector('audio');
          if (media) return media;
        }
        return null;
      }
      const score = media => {
        const rect = media.getBoundingClientRect();
        const area = rect.width * rect.height;
        const playingBoost = !media.paused && !media.ended ? 1_000_000 : 0;
        const currentBoost = Number(media.currentTime || 0);
        return playingBoost + area + currentBoost;
      };
      return [...candidates].sort((a, b) => score(b) - score(a))[0];
    },
    getMediaResumePosition(media, progress = null) {
      const currentTime = Number(media?.currentTime) || 0;
      const duration = Number(media?.duration);
      if (!progress || !Number.isFinite(progress.percent) || progress.percent <= 0 || progress.percent >= 100) return currentTime;
      if (currentTime >= 1 || !Number.isFinite(duration) || duration <= 2) return currentTime;
      const resumeAt = Math.min(duration - 1, duration * progress.percent / 100);
      return resumeAt > 1 && resumeAt > currentTime ? resumeAt : currentTime;
    },
    readMediaProgress(media) {
      if (!media) return null;
      const doc = media.ownerDocument || document;
      const signals = [];
      const playerSelector = '#video-box, .video-box, .video-container, .lms-graph-video, .video-js, xt-player, xt-wrap, .xt_video_player, #audio-box, .audio-box, .lms-graph-audio';
      const excluded = 'aside, nav, [role="dialog"], [aria-hidden="true"], .learning-space-student-chapter-nav, .learning-space-student-knowledge-nav, .main-company, .ai-chat, .unfinished-study, .logs-list, .leaf_list__wrap, #ykt-helper-iframe';
      const consider = (node, isUnitProgress = false) => {
        if (!node || !Courseware.isRendered(node)) return;
        if (node.closest?.(excluded)) return;
        const text = this.normalizeText(node.innerText ?? node.textContent ?? '');
        if (!text) return;
        if (/课程(?:总)?进度|整体进度|总进度/.test(text)) return;
        const percentMatch = text.match(/(\d{1,3}(?:\.\d+)?)\s*[%％]/);
        const pendingWord = /未完成|未开始|未观看|尚未学习/.test(text);
        if (isUnitProgress) {
          const numberMatch = text.match(/(?:完成度\s*[:：]?\s*)?(\d{1,3})(?:\s*[%％])?/);
          const percent = numberMatch ? Number(numberMatch[1]) : null;
          if (/^(?:已完成|未完成)$/.test(text) || /^完成度\s*[:：]?\s*\d{1,3}/.test(text)) {
            signals.push({ text, percent, done: /已完成/.test(text) && !pendingWord || percent === 100 });
          }
          return;
        }
        if (!percentMatch && !/已完成|已看完|已学完|未完成|未开始|未观看/.test(text)) return;
        if (text.length > 48) return;
        const percent = percentMatch ? Number(percentMatch[1]) : null;
        const done = percent !== null
          ? percent >= 100 && !pendingWord
          : /已完成|已看完|已学完|观看完成/.test(text) && !pendingWord;
        const label = this.normalizeText(node.closest('.progress-wrap, .rate-detail, .progress-text')?.innerText || '');
        const player = node.closest(playerSelector);
        const belongsToThisMedia = player
          ? player.contains(media) || media.contains(player)
          : /观看(?:覆盖率|进度)|视频(?:播放)?进度|音频(?:播放)?进度/.test(label);
        if (!belongsToThisMedia) return;
        signals.push({ text, percent, done });
      };
      const unitProgress = doc.querySelector('.learning-space-control-unit .rate-detail .text');
      if (unitProgress && Courseware.isRendered(unitProgress) && !unitProgress.closest?.(excluded)) consider(unitProgress, true);
      for (const node of doc.querySelectorAll('.progress-wrap .text, .progress-text, .rate-detail .text')) {
        if (node === unitProgress) continue;
        const label = this.normalizeText(node.closest('.progress-wrap, .rate-detail, .progress-text')?.innerText || '');
        if (/课程(?:总)?进度|整体进度|总进度/.test(label)) continue;
        consider(node, false);
      }
      if (!signals.length) return null;
      return signals.find(signal => !signal.done) || signals[0];
    },
    async waitForMediaProgressDone(media, timeout = 8000) {
      const started = Date.now();
      let sawSignal = false;
      while (!StopGate.isStopped() && Date.now() - started < timeout) {
        const progress = this.readMediaProgress(media);
        if (progress) {
          sawSignal = true;
          if (progress.done) return true;
        } else if (!sawSignal && Date.now() - started >= 1500) {
          return false;
        }
        await Utils.sleep(300);
      }
      return false;
    },
    isPlayerDone(media, { startTime = 0, minPlayedDelta = 0 } = {}) {
      if (!media) return false;
      const currentTime = Number(media?.currentTime || 0);
      const duration = Number(media?.duration || 0);
      const playedDelta = Math.max(0, currentTime - startTime);
      if (playedDelta < minPlayedDelta) return false;
      if (media?.ended) return true;
      if (duration > 1 && currentTime > 0 && duration - currentTime <= 1) return true;
      const display = document.querySelector('.xt_video_player_current_time_display')?.innerText?.trim() || '';
      const [current, total] = display.split(' / ').map(text => text?.trim());
      return Boolean(playedDelta >= minPlayedDelta && current && total && current === total);
    },
    keepAlive(shouldResume = () => true) {
      let lastMedia = null;
      const tick = () => {
        if (!shouldResume()) return;
        const media = this.getMedia();
        if (!media) return;
        if (lastMedia !== media) {
          lastMedia = media;
          media.addEventListener('pause', tick);
        }
        media.muted = true;
        media.defaultMuted = true;
        media.volume = 0;
        media.playbackRate = Config.playbackRate;
        if (media.paused && !media.ended && !Player.isNearEnd(media)) {
          media.play().catch(() => { });
        }
      };
      const timer = setInterval(tick, 500);
      document.addEventListener('visibilitychange', tick);
      window.addEventListener('focus', tick);
      tick();
      return () => {
        clearInterval(timer);
        if (lastMedia) lastMedia.removeEventListener('pause', tick);
        document.removeEventListener('visibilitychange', tick);
        window.removeEventListener('focus', tick);
      };
    },
    getActiveLeafTitle() {
      return document.querySelector('.leaf-item.is-active')?.innerText?.replace(/\s+/g, ' ').trim() || '';
    },
    getExerciseDocument() {
      const localHasExercise = document.querySelector('#app .container-body .container-problem')
        || document.querySelector('#app .container-problem')
        || document.querySelector('.container-problem');
      if (localHasExercise) return document;

      const frames = [...document.querySelectorAll('iframe')];
      for (const frame of frames) {
        try {
          const doc = frame.contentDocument;
          if (!doc?.body) continue;
          if (
            doc.querySelector('.container-problem')
            || doc.querySelector('.subject-item')
            || doc.querySelector('.item-body')
          ) {
            return doc;
          }
        } catch (_) {
          // ignore cross-document access failures
        }
      }
      return null;
    },
    getExerciseContainer() {
      const exerciseDoc = this.getExerciseDocument();
      return exerciseDoc?.querySelector('#app .container-body .container-problem')
        || exerciseDoc?.querySelector('#app .container-problem')
        || exerciseDoc?.querySelector('.container-problem')
        || null;
    },
    getExerciseQuestionTabs(root = this.getExerciseContainer()) {
      if (!root) return [];
      const selectors = [
        '.subject-item.J_order',
        '.subject-item',
        '.problem-index-item',
        '.question-index-item',
        '[class*="subject-item"]',
        '[class*="problem-index"]',
        '[class*="question-index"]'
      ].join(',');
      const all = [...root.querySelectorAll(selectors)];
      return all.filter((el, index, arr) => {
        if (!this.isVisibleElement(el)) return false;
        if (arr.indexOf(el) !== index) return false;
        const text = this.normalizeText(el.innerText);
        return text && text.length <= 20;
      });
    },
    getExerciseQuestionBody(root = this.getExerciseContainer()) {
      if (!root) return null;
      const itemType = root.querySelector('.item-type');
      if (itemType?.parentElement && this.isVisibleElement(itemType.parentElement)) return itemType.parentElement;
      const selectors = [
        '.item-body',
        '.problem-content',
        '.question-content',
        '.problem-main',
        '.problem-body',
        '.question-body',
        '[class*="problem-content"]',
        '[class*="question-content"]',
        '[class*="problem-body"]',
        '[class*="question-body"]'
      ];
      for (const selector of selectors) {
        const match = [...root.querySelectorAll(selector)].find(el => this.isVisibleElement(el));
        if (match) return match;
      }
      return root;
    },
    isExerciseAnswered(root = this.getExerciseContainer()) {
      if (!root) return false;
      const disabled = root.querySelector('.el-button.el-button--info.is-disabled.is-plain')
        || root.querySelector('button[disabled]');
      if (disabled) return true;
      const statusSelectors = [
        '.result',
        '.status',
        '.answer-status',
        '[class*="result"]',
        '[class*="status"]'
      ];
      for (const selector of statusSelectors) {
        const statusNode = [...root.querySelectorAll(selector)]
          .find(el => this.isVisibleElement(el) && /已完成|已作答|已提交|回答正确|回答错误/.test(this.normalizeText(el.innerText)));
        if (statusNode) return true;
      }
      return false;
    },
    getExerciseActionButton(root = this.getExerciseContainer(), pattern = /提交|保存|确认|确定|下一题|下一道|下一步|完成本题/) {
      if (!root) return null;
      const selectors = 'button, .el-button, [role="button"], [class*="button"]';
      const nodes = [
        ...root.querySelectorAll(selectors),
        ...document.querySelectorAll(selectors)
      ];
      return nodes.find(el => this.isVisibleElement(el) && pattern.test(this.normalizeText(el.innerText)));
    },
    getAllScourse() { // 获得ai-workspace的课程列表
      const list = document?.querySelectorAll(".nav-item-leaf-box")
      if (!list) panel.warn("没有发现课程资源")
      return list
    }
  };

  // ---- 防切屏 ----
  function preventScreenCheck() {
    const win = unsafeWindow;
    const blackList = new Set(['visibilitychange', 'blur', 'pagehide']);
    win._addEventListener = win.addEventListener;
    win.addEventListener = (...args) => blackList.has(args[0]) ? undefined : win._addEventListener(...args);
    document._addEventListener = document.addEventListener;
    document.addEventListener = (...args) => blackList.has(args[0]) ? undefined : document._addEventListener(...args);
    Object.defineProperties(document, {
      hidden: { value: false },
      visibilityState: { value: 'visible' },
      hasFocus: { value: () => true },
      onvisibilitychange: { get: () => undefined, set: () => { } },
      onblur: { get: () => undefined, set: () => { } }
    });
    Object.defineProperties(win, {
      onblur: { get: () => undefined, set: () => { } },
      onpagehide: { get: () => undefined, set: () => { } }
    });
  }

  // ---- OCR & AI ----
  const Solver = {
    async recognize(element) {
      if (!element) return '无元素';
      try {
        panel.log('正在截图...');
        const canvas = await html2canvas(element, {
          useCORS: true,
          logging: false,
          scale: 2,
          backgroundColor: '#ffffff'
        });
        panel.log('正在 OCR 识别 (首轮较慢)...');
        const { data: { text } } = await Tesseract.recognize(canvas, 'chi_sim', {
          logger: m => {
            if (m.status === 'downloading tesseract lang') {
              console.log(`正在下载语言包 ${(m.progress * 100).toFixed(0)}%`);
            }
          }
        });
        return text.replace(/\s+/g, ' ').trim();
      } catch (err) {
        console.error('OCR error:', err);
        panel.log(`OCR 失败: ${err.message || '网络错误'}`);
        return 'OCR识别出错';
      }
    },
    async askAI(ocrText, optionCount = 0) {
      const saved = Store.getAIConf();
      const API_URL = saved.url;
      const API_KEY = saved.key;
      const MODEL_NAME = saved.model;
      const API_FORMAT = saved.apiFormat || 'openai';
      const AUTH_METHOD = saved.authMethod || 'bearer';
      return new Promise((resolve, reject) => {
        if (!API_KEY || API_KEY.includes('sk-xxxx')) {
          const msg = '⚠️ 请在 [AI配置] 中填写有效的 API Key';
          panel.log(msg);
          reject(msg);
          return;
        }
        const maxChar = String.fromCharCode(65 + optionCount - 1);
        const rangeStr = optionCount ? `A-${maxChar}` : 'A-D';
        const prompt = `
你是专业做题助手，请分析 OCR 文本，判断题型后给出答案。
强约束：
1) 本题只有 ${optionCount || '若干'} 个选项，范围 ${rangeStr}
2) 忽略 OCR 错误的选项字母，按出现顺序映射 A/B/C/D...
3) 输出格式必须包含“正确答案：”前缀，例如 正确答案：A 或 正确答案：ABD 或 正确答案：对/错
题目内容：
${ocrText}
`;
        const systemPrompt = "你是一个只输出答案的助手。判断题输出'对'或'错'，选择题输出字母。";

        // 构建认证 header
        const authHeader = AUTH_METHOD === 'x-api-key'
          ? { 'x-api-key': API_KEY }
          : { 'Authorization': `Bearer ${API_KEY}` };

        if (API_FORMAT === 'anthropic') {
          // Anthropic API 格式
          const headers = {
            'Content-Type': 'application/json',
            ...authHeader
          };
          // 只有原生 Anthropic API 才需要 anthropic-version，代理通常不需要
          if (API_URL.includes('api.anthropic.com')) {
            headers['anthropic-version'] = '2023-06-01';
          }
          const requestBody = {
            model: MODEL_NAME,
            max_tokens: 1024,
            system: systemPrompt,
            messages: [
              { role: 'user', content: prompt }
            ]
          };
          // 调试日志（不输出敏感认证头）
          console.log('[AI请求] URL:', API_URL);
          panel.log(`请求 ${API_URL}...`);
          GM_xmlhttpRequest({
            method: 'POST',
            url: API_URL,
            headers,
            data: JSON.stringify(requestBody),
            timeout: 120000, // 120秒，思考模型需要更长响应时间
            onload: res => {
              console.log('[AI响应] Status:', res.status);
              console.log('[AI响应] Response:', res.responseText);
              if (res.status === 200) {
                try {
                  const json = JSON.parse(res.responseText);
                  // Anthropic 返回格式: content[0].text
                  const answerText = json.content?.[0]?.text || json.choices?.[0]?.message?.content;
                  resolve(answerText);
                } catch (e) {
                  reject('JSON 解析失败');
                }
              } else {
                const err = `请求失败: HTTP ${res.status} - ${res.responseText}`;
                panel.log(err);
                reject(err);
              }
            },
            onerror: () => reject('网络错误'),
            ontimeout: () => reject('请求超时')
          });
        } else {
          // OpenAI API 格式（默认）
          GM_xmlhttpRequest({
            method: 'POST',
            url: API_URL,
            headers: {
              'Content-Type': 'application/json',
              ...authHeader
            },
            data: JSON.stringify({
              model: MODEL_NAME,
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: prompt }
              ],
              temperature: 0.1
            }),
            timeout: 120000, // 120秒，思考模型需要更长响应时间
            onload: res => {
              if (res.status === 200) {
                try {
                  const json = JSON.parse(res.responseText);
                  const answerText = json.choices[0].message.content;
                  resolve(answerText);
                } catch (e) {
                  reject('JSON 解析失败');
                }
              } else {
                const err = `请求失败: HTTP ${res.status}`;
                panel.log(err);
                reject(err);
              }
            },
            onerror: () => reject('网络错误'),
            ontimeout: () => reject('请求超时')
          });
        }
      });
    },
    async autoSelectAndSubmit(aiResponse, itemBodyElement) {
      const match = aiResponse.match(/(?:正确)?答案[：:]?\s*([A-F]+(?:[,，][A-F]+)*|[对错]|正确|错误)/i);
      if (!match) {
        panel.log('⚠️ 未提取到有效选项，请人工检查');
        return;
      }
      let answerRaw = match[1].replace(/[,，]/g, '').trim();
      const map = { 'A': 0, 'B': 1, 'C': 2, 'D': 3, 'E': 4, 'F': 5 };
      let targetIndices = [];
      if (answerRaw === '对' || answerRaw === '正确') {
        targetIndices = [0];
      } else if (answerRaw === '错' || answerRaw === '错误') {
        targetIndices = [1];
      } else {
        for (const char of answerRaw.toUpperCase()) {
          if (map[char] !== undefined) targetIndices.push(map[char]);
        }
      }
      if (!targetIndices.length) return;
      panel.log(`✅ AI 建议选：${answerRaw}`);

      const listContainer = itemBodyElement.querySelector('.list-inline.list-unstyled-radio') ||
        itemBodyElement.querySelector('.list-unstyled.list-unstyled-radio') ||
        itemBodyElement.querySelector('.list-unstyled') ||
        itemBodyElement.querySelector('ul.list') ||
        itemBodyElement.querySelector('[class*="option-list"]') ||
        itemBodyElement.querySelector('[class*="answer-list"]') ||
        itemBodyElement.querySelector('ul') ||
        itemBodyElement.querySelector('[role="radiogroup"]');
      if (!listContainer) {
        panel.log('⚠️ 未找到选项容器');
        return;
      }
      const options = listContainer.querySelectorAll('li, .option-item, .answer-item, [class*="option-item"], [class*="answer-item"]');
      for (const idx of targetIndices) {
        if (!options[idx]) continue;
        const clickable = options[idx].querySelector('label.el-radio') ||
          options[idx].querySelector('label.el-checkbox') ||
          options[idx].querySelector('.el-radio__label') ||
          options[idx].querySelector('.el-checkbox__label') ||
          options[idx].querySelector('[role="radio"]') ||
          options[idx].querySelector('[role="checkbox"]') ||
          options[idx].querySelector('input') ||
          options[idx];
        clickable.click();
        await Utils.sleep(150);
      }
      const submitBtn = (() => {
        const ownerDocument = itemBodyElement.ownerDocument || document;
        const roots = [itemBodyElement.parentElement, itemBodyElement, ownerDocument].filter(Boolean);
        const matchText = text => /提交|保存|确认|确定|提交答案/.test(text);
        for (const root of roots) {
          const local = root.querySelectorAll('button, .el-button, [role="button"]');
          for (const btn of local) {
            if (btn.offsetParent !== null && matchText(btn.innerText || '')) return btn;
          }
        }
        const global = ownerDocument.querySelectorAll('.el-button.el-button--primary.el-button--medium');
        for (const btn of global) {
          if (matchText(btn.innerText || '') && btn.offsetParent !== null) return btn;
        }
        return null;
      })();
      if (submitBtn) {
        panel.log('正在提交...');
        submitBtn.click();
      } else {
        panel.log('⚠️ 未找到提交按钮，请手动提交');
      }
    }
  };

  // ---- “未完成”学习列表（新版课程主页的独立待办页签） ----
  class UnfinishedRunner {
    constructor(panel) {
      this.panel = panel;
      this.maxAttempts = 3;
    }

    normalizeText(value) {
      return String(value || '').replace(/\s+/g, ' ').trim();
    }

    isVisible(element) {
      if (!element || element.nodeType !== 1) return false;
      const rect = element.getBoundingClientRect?.();
      if (!rect || rect.width <= 0 || rect.height <= 0) return false;
      const style = (element.ownerDocument?.defaultView || window).getComputedStyle?.(element);
      return !style || (style.display !== 'none' && style.visibility !== 'hidden');
    }

    getRoot() {
      return [...document.querySelectorAll('.unfinished-study')].find(root => this.isVisible(root)) || null;
    }

    getItems(root = this.getRoot()) {
      if (!root) return [];
      const usedKeys = new Set();
      const items = [];
      [...root.querySelectorAll('.unfinished-study__item')].forEach((element, index) => {
        if (!this.isVisible(element)) return;
        const titleElement = element.querySelector('.unfinished-study__item-title');
        const typeElement = element.querySelector('.unfinished-study__type-text');
        const statusElement = element.querySelector('.unfinished-study__item-status');
        const scoreTag = element.querySelector('.unfinished-study__score-tag');
        const arrow = element.querySelector('.unfinished-study__arrow');
        const title = this.normalizeText(titleElement?.innerText ?? titleElement?.textContent ?? '');
        const type = this.normalizeText(typeElement?.innerText ?? typeElement?.textContent ?? '');
        const statusText = this.normalizeText(statusElement?.innerText ?? statusElement?.textContent ?? '');
        // 雨课堂只在 is_score=true 的条目上渲染 .unfinished-study__score-tag（文案“计分”）；其余即选学/非计分项
        const scored = Boolean(scoreTag);
        // 正在进行的课堂：状态区显示绿色“上课中”（英文端 In Class），右侧不是页数进度；不能等它结束，直接跳过
        const ongoingClass = /上课中|正在上课|In Class/i.test(statusText)
          || /ongoing|in-class|lesson-going|is-going/i.test(String(element.className || ''));
        const rawKey = String(titleElement?.getAttribute('data-title-key') || '').trim();
        let key = rawKey || `fallback:${type}|${title}|${index}`;
        if (usedKeys.has(key)) {
          let suffix = 2;
          while (usedKeys.has(`${key}#${suffix}`)) suffix++;
          key = `${key}#${suffix}`;
        }
        usedKeys.add(key);
        const locked = element.classList.contains('unfinished-study__item--locked')
          || Boolean(arrow?.disabled)
          || arrow?.getAttribute('aria-disabled') === 'true';
        const done = Boolean(statusElement && (
          statusElement.classList.contains('unfinished-study__item-status--done')
          || statusElement.classList.contains('unfinished-study__item-status--success')
        ));
        items.push({ key, title, type, scored, ongoingClass, locked, done, element, arrow, index });
      });
      return items;
    }

    async waitForList(timeout = 25000) {
      const started = Date.now();
      let nextRetryAt = 0;
      while (!StopGate.isStopped() && Date.now() - started < timeout) {
        const root = this.getRoot();
        if (root) {
          const items = this.getItems(root);
          if (items.length) return { status: 'items', items };
          const empty = root.querySelector('.unfinished-study__state-empty');
          if (empty) return { status: 'empty', items };
          const retry = root.querySelector('.unfinished-study__retry');
          if (retry && this.isVisible(retry) && Date.now() >= nextRetryAt) {
            nextRetryAt = Date.now() + 3000;
            try {
              retry.click();
            } catch (_) { }
          }
        }
        await Utils.sleep(400);
      }
      return { status: 'timeout', items: [] };
    }

    async run() {
      if (StopGate.isStopped()) return;
      const classroomId = Utils.getCurrentClassroomId() || location.pathname;
      Store.setPendingAutoStart(Utils.getCurrentClassroomId(), location.href);
      const onlyScoreAtStart = Boolean(Store.getFeatureConf().onlyScore);
      this.panel.log(`检测到雨课堂“未完成”学习列表，开始按列表逐项处理${onlyScoreAtStart ? '（已勾选：只刷计分项，跳过选学）' : '（计分项和选学项都处理）'}`);

      let state = Store.getUnfinishedQueue();
      if (!state || String(state.classroomId) !== String(classroomId)) {
        state = {
          classroomId,
          listUrl: location.href,
          attempts: {},
          completed: [],
          skipped: [],
          current: null,
          startedAt: Date.now()
        };
      }
      state.listUrl = location.href;
      state.attempts = state.attempts && typeof state.attempts === 'object' ? state.attempts : {};
      state.completed = Array.isArray(state.completed) ? state.completed : [];
      state.skipped = Array.isArray(state.skipped) ? state.skipped : [];
      state.current = state.current && typeof state.current === 'object' ? state.current : null;
      Store.setUnfinishedQueue(state);

      while (true) {
        if (StopGate.isStopped()) return;
        const ready = await this.waitForList();
        if (StopGate.isStopped()) return;
        if (ready.status === 'timeout') {
          state.listRecoveries = Number(state.listRecoveries || 0) + 1;
          Store.setUnfinishedQueue(state);
          Store.setQueueTabResume(true);
          Store.setPendingAutoStart(Utils.getCurrentClassroomId(), state.listUrl || location.href);
          this.panel.warn(`“未完成”列表加载超时，${Config.unfinishedRecoveryDelay / 1000} 秒后自动刷新重试（第 ${state.listRecoveries} 次恢复）`);
          await Utils.sleep(Config.unfinishedRecoveryDelay);
          if (StopGate.isStopped()) return;
          location.reload();
          return;
        }
        state.listRecoveries = 0;
        const items = ready.items || [];
        const onlyScore = Boolean(Store.getFeatureConf().onlyScore);

        // 严格顺序闸门：上一项必须在列表里消失（或标记完成）才能进入下一项
        if (state.current) {
          const previous = state.current;
          const stillThere = items.find(item => item.key === previous.key);
          if (!stillThere || stillThere.done) {
            if (!state.completed.includes(previous.key)) state.completed.push(previous.key);
            state.current = null;
            state.skipped = state.skipped.filter(key => key !== previous.key);
            Store.setUnfinishedQueue(state);
            this.panel.log(`✅ 未完成列表已刷新并确认完成：${previous.type ? `[${previous.type}] ` : ''}${previous.title || previous.key}`);
          } else if (stillThere.ongoingClass) {
            state.current = null;
            Store.setUnfinishedQueue(state);
            this.panel.log(`⏭️ 检测到正在上课的课堂「${previous.title || previous.key}」，已跳过，继续下一项`);
          } else if (onlyScore && !stillThere.scored) {
            state.current = null;
            Store.setUnfinishedQueue(state);
            this.panel.log(`⏭️ 已开启“只刷计分项”，停止处理尚未完成的选学项：${previous.title || previous.key}`);
          } else if (stillThere.locked) {
            state.current = null;
            if (!state.skipped.includes(previous.key)) state.skipped.push(previous.key);
            Store.setUnfinishedQueue(state);
            this.panel.warn(`「${previous.title || previous.key}」当前不可打开，已跳过`);
          } else if (previous.targetCompleted) {
            // 目标页已正常完成，但平台列表尚未刷新：定时自动刷新未完成界面直到该项消失
            const refreshedTimes = Number(previous.autoRefreshes || 0);
            const maxAutoRefresh = Math.max(1, Number(Config.unfinishedMaxAutoRefresh) || 20);
            if (refreshedTimes >= maxAutoRefresh) {
              const recheckCount = Number(previous.recheckCount || 0) + 1;
              state.attempts[previous.key] = 0;
              state.current = {
                ...previous,
                targetCompleted: false,
                autoRefreshes: 0,
                verifyStage: 1,
                recheckCount,
                lastRecoveryReason: `页面报告完成，但刷新 ${maxAutoRefresh} 次后仍未从未完成列表移除`
              };
              Store.setUnfinishedQueue(state);
              this.panel.warn(`🔁 「${previous.title || previous.key}」页面虽报告完成，但刷新 ${maxAutoRefresh} 次列表仍未更新；自动重新进入检查实际状态（第 ${recheckCount} 次复查）`);
              await Utils.sleep(Config.unfinishedRecoveryDelay);
              if (StopGate.isStopped()) return;
            } else {
              const refreshNumber = refreshedTimes + 1;
              const refreshDelay = Math.max(0, Number(Config.unfinishedRefreshDelay) || 0);
              state.current = { ...previous, verifyStage: 1, autoRefreshes: refreshNumber };
              Store.setUnfinishedQueue(state);
              Store.setQueueTabResume(true);
              this.panel.log(`🔄 「${previous.title || previous.key}」已完成，平台列表尚未同步；${(refreshDelay / 1000).toFixed(1)} 秒后自动刷新未完成界面核对（${refreshNumber}/${maxAutoRefresh}）`);
              await Utils.sleep(refreshDelay);
              if (StopGate.isStopped()) return;
              this.panel.log(`正在自动刷新未完成界面（第 ${refreshNumber} 次）...`);
              location.reload();
              return;
            }
          } else if (Number(previous.verifyStage || 0) < 1) {
            // 刚从目标页回来：给平台心跳/进度上报留时间，再刷新列表做一次权威复核
            state.current = { ...previous, verifyStage: 1 };
            Store.setUnfinishedQueue(state);
            this.panel.log(`⏳ 「${previous.title || previous.key}」尚未显示完成，等待进度同步后刷新核对（不会进入下一项）`);
            await Utils.sleep(2500);
            if (StopGate.isStopped()) return;
            Store.setQueueTabResume(true);
            this.panel.log('刷新未完成列表，核对上一项是否已标记完成...');
            location.reload();
            return;
          } else if ((state.attempts[previous.key] || 0) >= this.maxAttempts) {
            const recheckCount = Number(previous.recheckCount || 0) + 1;
            const lastReason = previous.lastAttemptSucceeded ? '上次报告完成但列表未更新' : '上次未确认完成';
            state.attempts[previous.key] = 0;
            state.current = {
              ...previous,
              targetCompleted: false,
              autoRefreshes: 0,
              verifyStage: 1,
              recheckCount,
              lastRecoveryReason: `连续 ${this.maxAttempts} 次处理仍未从未完成列表移除（${lastReason}）`
            };
            Store.setUnfinishedQueue(state);
            this.panel.warn(`🔁 「${previous.title || previous.key}」连续 ${this.maxAttempts} 次处理仍未显示完成（${lastReason}）；自动重新进入复核，不再停下等待（第 ${recheckCount} 次复查）`);
            await Utils.sleep(Config.unfinishedRecoveryDelay);
            if (StopGate.isStopped()) return;
          }
        }

        const unlocked = items.filter(item => !item.locked && !item.done);
        const ongoingCount = unlocked.filter(item => item.ongoingClass).length;
        if (ongoingCount > 0) this.panel.log(`⏭️ 检测到 ${ongoingCount} 个正在上课的课堂（状态：上课中），自动跳过`);
        const candidates = unlocked.filter(item => !item.ongoingClass && (!onlyScore || item.scored));
        if (!candidates.length) {
          const completedCount = state.completed.length;
          if (ongoingCount > 0) {
            const electiveCount = unlocked.filter(item => !item.ongoingClass && !item.scored).length;
            this.panel.log(`✅ 正在上课的 ${ongoingCount} 个课堂已跳过${onlyScore && electiveCount > 0 ? `，另跳过 ${electiveCount} 个选学/非计分项` : ''}，其余没有待处理项`);
          } else if (onlyScore) {
            const electiveCount = unlocked.filter(item => !item.scored).length;
            this.panel.log(electiveCount > 0
              ? `✅ 已开启“只刷计分项”：计分项已处理完，跳过 ${electiveCount} 个选学/非计分项`
              : '✅ 已开启“只刷计分项”：未完成列表中没有待处理的计分项');
          } else {
            this.panel.log(completedCount
              ? `🎉 未完成列表已处理完毕，本轮确认完成 ${completedCount} 项`
              : '未完成列表当前没有待处理任务');
          }
          break;
        }

        let next = null;
        if (state.current) next = candidates.find(item => item.key === state.current.key) || null;
        if (!next) next = candidates.find(item => (state.attempts[item.key] || 0) < this.maxAttempts) || null;
        if (!next) {
          next = candidates[0];
          state.attempts[next.key] = 0;
        }
        if (next.ongoingClass) {
          this.panel.log(`⏭️ 「${next.title || next.key}」正在上课中，跳过并继续下一项`);
          continue;
        }

        const attempt = (state.attempts[next.key] || 0) + 1;
        state.attempts[next.key] = attempt;
        state.current = {
          key: next.key,
          title: next.title,
          type: next.type,
          startedAt: Date.now(),
          verifyStage: 0,
          targetCompleted: false,
          autoRefreshes: 0,
          recheckCount: Number(state.current?.recheckCount || 0),
          lastAttemptSucceeded: null,
          lastRecoveryReason: state.current?.lastRecoveryReason || null
        };
        state.skipped = state.skipped.filter(key => key !== next.key);
        Store.setUnfinishedQueue(state);
        Store.setPendingAutoStart(Utils.getCurrentClassroomId(), location.href);
        Store.setQueueTabResume(true);

        const position = items.indexOf(next) + 1;
        this.panel.log(`▶ 处理未完成 ${position}/${items.length}：${next.type ? `[${next.type}] ` : ''}${next.title || next.key}（第 ${attempt}/${this.maxAttempts} 次）`);
        try {
          next.element.scrollIntoView({ block: 'center', behavior: 'smooth' });
        } catch (_) { }
        await Utils.sleep(350);
        if (StopGate.isStopped()) return;
        const beforeUrl = location.href;
        const clickTarget = next.arrow && !next.locked ? next.arrow : next.element;
        try {
          clickTarget.click();
        } catch (_) { }
        const navigated = await Utils.poll(
          () => location.href !== beforeUrl || !next.element.isConnected,
          { interval: 200, timeout: 6000 }
        );
        if (StopGate.isStopped()) return;
        if (!navigated) {
          state.current = { ...state.current, verifyStage: 1 };
          Store.setUnfinishedQueue(state);
          if (attempt >= this.maxAttempts) {
            const recheckCount = Number(state.current.recheckCount || 0) + 1;
            state.attempts[next.key] = 0;
            state.current = {
              ...state.current,
              verifyStage: 1,
              targetCompleted: false,
              autoRefreshes: 0,
              recheckCount,
              lastRecoveryReason: `点击“${next.title || next.key}”后页面未跳转`
            };
            Store.setUnfinishedQueue(state);
            Store.setQueueTabResume(true);
            this.panel.warn(`🔁 「${next.title || next.key}」多次点击仍未跳转；自动刷新列表并重新定位该项检查（第 ${recheckCount} 次复查）`);
            await Utils.sleep(Config.unfinishedRecoveryDelay);
            if (StopGate.isStopped()) return;
            location.reload();
            return;
          }
          this.panel.warn(`「${next.title || next.key}」点击后尚未跳转，稍后重试当前项（不会进入下一项）`);
          await Utils.sleep(1200);
          continue;
        }
        // 已发起跳转；新页面会凭断点自动启动并处理该项，完成后回到此列表继续下一项
        return;
      }

      if (StopGate.isStopped()) return;
      Store.clearUnfinishedQueue();
      Store.clearPendingAutoStart();
      Store.setQueueTabResume(false);
      Store.setUserArmed(false);
      this.panel.resetStartButton('本轮结束');
    }
  }

  // ---- 未完成队列跳转后的目标页（兼容 studentCards、xcloud 等独立内容路由） ----
  class QueuedContentRunner {
    constructor(panel) {
      this.panel = panel;
    }

    getTitle() {
      return AiWorkspace.normalizeText(
        document.querySelector('.header-bar')?.firstElementChild?.innerText
        || document.querySelector('.courseware-title, .header-title, .ppt-title, .video-title, .lesson-title, .title')?.innerText
        || AiWorkspace.getActiveLeafTitle()
        || document.title
        || '当前任务'
      );
    }

    findMedia(roots = Courseware.getRoots()) {
      for (const root of roots) {
        let candidates = [];
        try {
          candidates = [...root.querySelectorAll('video, audio')];
        } catch (_) {
          continue;
        }
        const visible = candidates.find(media => {
          if (media.tagName.toLowerCase() === 'audio') return true;
          const rect = media.getBoundingClientRect?.();
          return Boolean(rect && rect.width > 0 && rect.height > 0);
        });
        if (visible) return visible;
      }
      return null;
    }

    async waitForContent(timeout = 30000) {
      const started = Date.now();
      while (!StopGate.isStopped() && Date.now() - started < timeout) {
        const roots = Courseware.getRoots();
        if (
          this.findMedia(roots)
          || roots.some(root => Boolean(root.querySelector(Courseware.strongViewerSelector)))
          || Boolean(Courseware.findEntryButton(roots))
          || roots.some(root => Boolean(root.querySelector('.video-box')))
          || Boolean(AiWorkspace.getExerciseContainer())
        ) {
          return true;
        }
        await Utils.sleep(400);
      }
      return false;
    }

    async handleCurrentPage() {
      const ready = await this.waitForContent();
      if (StopGate.isStopped()) return false;
      if (!ready) {
        this.panel.warn('目标页等待超时，未找到视频、音频或课件播放器');
        return false;
      }

      let roots = Courseware.getRoots();
      let media = this.findMedia(roots);
      const pathname = location.pathname;
      const hint = [
        document.querySelector('.el-card__header')?.innerText || '',
        document.querySelector('.dialog-header')?.innerText || '',
        document.querySelector('.header-bar')?.innerText || ''
      ].join(' ');
      const coursewarePath = /\/(?:studentcards?|courseware|ppt)(?:\/|$)/i.test(pathname);
      const strongViewer = roots.some(root => Boolean(root.querySelector(Courseware.strongViewerSelector)));
      const entryButton = Boolean(Courseware.findEntryButton(roots));
      const tryCourseware = coursewarePath || strongViewer || entryButton
        || (!media && Courseware.isPptContext(hint, roots));

      if (tryCourseware) {
        const title = this.getTitle();
        this.panel.log(`尝试按课件处理目标页：${title}`);
        const played = await Courseware.play(title, this.panel);
        if (StopGate.isStopped()) return false;
        if (played) {
          const videosOk = await Courseware.playVideos(this.panel);
          if (StopGate.isStopped()) return false;
          if (!videosOk) {
            this.panel.warn(`${title} 内含视频未全部播放完成`);
            return false;
          }
          const progressConfirmed = await Courseware.finish(this.panel);
          if (StopGate.isStopped()) return false;
          if (!progressConfirmed) return false;
          this.panel.log(`${title} 课件处理完成`);
          return true;
        }
        // 已经进入课件阅读但切页/已读校验失败：绝不回退成只播视频而误报完成
        if (Courseware.lastPlayFailure === 'unverified' || StopGate.isStopped()) return false;
      }

      roots = Courseware.getRoots();
      media = this.findMedia(roots);
      if (media) {
        const type = media.tagName.toLowerCase() === 'audio' ? 'audio' : 'video';
        this.panel.log(`检测到${type === 'audio' ? '音频' : '视频'}播放器，开始接管播放`);
        return await new AiWorkspaceRunner(this.panel).handleMedia({ type, leafId: this.getTitle() });
      }
      if (roots.some(root => Boolean(root.querySelector('.video-box')))) {
        return await Courseware.playVideos(this.panel);
      }
      if (AiWorkspace.getExerciseContainer()) {
        return await new AiWorkspaceRunner(this.panel).handleExercise({ type: 'exercise', leafId: this.getTitle() });
      }
      this.panel.warn('目标页没有可识别的播放器或课件结构');
      return false;
    }

    async run() {
      if (StopGate.isStopped()) return;
      Courseware.lastNativeReportAcknowledged = false;
      Player.lastFastCompletion = false;
      this.panel.log(`检测到未完成队列的当前任务，开始处理目标页：${location.pathname}`);
      let ok = false;
      try {
        ok = await this.handleCurrentPage();
      } catch (err) {
        this.panel.warn(`目标页处理异常：${err?.message || err}`);
      }
      if (StopGate.isStopped()) {
        this.panel.log('已停止，取消返回列表和后续任务');
        return;
      }
      const nativeConfirmed = Boolean(ok && (Courseware.lastNativeReportAcknowledged || Player.lastFastCompletion));
      Store.markUnfinishedTargetResult(ok);
      if (ok) {
        this.panel.log(nativeConfirmed
          ? '目标页已由平台确认完成，立即返回未完成列表继续下一项'
          : '目标页处理完成，正在返回未完成列表继续下一项');
      } else {
        this.panel.warn('目标页未能确认完成，返回未完成列表复查');
      }
      // 平台已确认阅读完成时无需再盲等；其余查看器才给进度同步留时间
      await Utils.sleep(nativeConfirmed ? 500 : 3500);
      if (StopGate.isStopped()) return;
      const queue = Store.getUnfinishedQueue();
      const pending = Store.getPendingAutoStart();
      const returnUrl = queue?.listUrl || pending?.returnUrl || '';
      if (!returnUrl) {
        this.panel.warn('未找到未完成列表的返回地址，请返回列表后重新点击开始');
        this.panel.resetStartButton('继续刷课');
        return;
      }
      if (location.href === returnUrl) {
        location.reload();
      } else {
        location.href = returnUrl;
      }
    }
  }

  // ---- v2 逻辑 ----
  class V2Runner {
    constructor(panel) {
      this.panel = panel;
      this.baseUrl = location.href;
      const { current } = Store.getProgress(this.baseUrl);
      this.outside = current.outside;
      this.inside = current.inside;
      this.shouldStop = false;
    }

    updateProgress(outside, inside = 0) {
      this.outside = outside;
      this.inside = inside;
      Store.setProgress(this.baseUrl, outside, inside);
    }

    async waitForExternalHandoff(timeout = 1200) {
      await Utils.sleep(timeout);
      if (document.visibilityState === 'hidden' || !document.hasFocus()) {
        this.shouldStop = true;
        this.panel.log('已交给新页面继续，返回目录页后会自动续跑');
        return true;
      }
      return false;
    }

    checkCompletionStatus(statusBox, statusText) {
      // 1. 检查明确的完成状态文本
      if (statusText.includes('已完成') || statusText.includes('已读')) {
        return true;
      }

      // 2. 检查明确的未完成状态文本
      if (statusText.includes('未开始') || statusText.includes('未读') || statusText.includes('进行中')) {
        return false;
      }

      // 3. 检查学习进度数字比例
      const progressMatch = statusText.match(/(\d+)\/(\d+)/);
      if (progressMatch) {
        const [, current, total] = progressMatch;
        const currentNum = parseInt(current, 10);
        const totalNum = parseInt(total, 10);

        // 根据数字进度判断：相等且大于0表示已完成
        return currentNum === totalNum && totalNum > 0;
      }

      // 默认返回false（未完成）
      return false;
    }

    async run() {
      this.panel.log(`检测到已播放到第 ${this.outside} 集，继续刷课...`);
      // 在课件页恢复时直接续播当前内容，不重新走列表流程
      if (location.pathname.includes('/studentCards/')) {
        const videoBox = document.querySelector('.video-box');
        const classType = document.querySelector('.el-card__header')?.innerText || '';
        const className = document.querySelector('.dialog-header')?.firstElementChild?.innerText || '课件';
        const boxText = videoBox?.innerText || '';
        if (Courseware.isPptContext(`${classType} ${className}`)) {
          this.panel.log('检测到当前课件页，开始翻阅 PPT');
          const played = await Courseware.play(className, this.panel);
          if (played) await Courseware.playVideos(this.panel);
          history.back();
          await Utils.sleep(1000);
        } else if ((videoBox || document.querySelector('video')) && !boxText.includes('已完成')) {
          this.panel.log('检测到当前课件页，直接续播当前内容');
          await this.waitCoursewareVideo();
          history.back();
          await Utils.sleep(1000);
        }
      }
      while (true) {
        await this.autoSlide();
        const list = document.querySelector('.logs-list')?.childNodes;
        if (!list || !list.length) {
          // 可能停留在课件页：跳回目录页继续，避免无限重试
          const pending = Store.getPendingAutoStart();
          const returnUrl = pending?.returnUrl
            || (pending?.classroomId ? `/v2/web/studentLog/${pending.classroomId}` : '');
          if (returnUrl && !location.pathname.includes('/studentLog/')) {
            this.panel.log('当前页面无课程列表，返回目录页继续');
            location.href = returnUrl;
            return;
          }
          this.panel.log('未找到课程列表，稍后重试');
          await Utils.sleep(2000);
          continue;
        }
        console.log(`当前集数:${this.outside}/全部集数${list.length}`);
        if (this.outside >= list.length) {
          this.panel.log('课程刷完啦 🎉');
          this.panel.resetStartButton('刷完啦~');
          Store.removeProgress(this.baseUrl);
          Store.clearPendingAutoStart();
          break;
        }
        const course = list[this.outside]?.querySelector('.content-box')?.querySelector('section');
        if (!course) {
          this.panel.log('未找到当前课程节点，跳过');
          this.updateProgress(this.outside + 1, 0);
          continue;
        }
        const type = course.querySelector('.tag')?.querySelector('use')?.getAttribute('xlink:href') || 'piliang';
        const title = course.querySelector('h2')?.innerText?.trim() || `第${this.outside + 1}项`;

        // 预检查完成状态
        const statusBox = course.querySelector('.statistics-box .aside');
        const statusText = statusBox?.innerText || '';

        // 判断是否已完成
        let isCompleted = this.checkCompletionStatus(statusBox, statusText);

        if (isCompleted) {
          this.panel.log(`✅ ${title} 已完成，跳过`);
          this.updateProgress(this.outside + 1, 0);
          continue;
        }

        this.panel.log(`刷课状态：第 ${this.outside + 1}/${list.length} 个，类型 ${type}，标题：${title}`);
        if (type.includes('shipin')) {
          await this.handleVideo(course);
        } else if (type.includes('piliang')) {
          await this.handleBatch(course, list);
        } else if (type.includes('ketang')) {
          await this.handleClassroom(course);
        } else if (type.includes('kejian')) {
          await this.handleCourseware(course);
        } else if (type.includes('kaoshi')) {
          this.panel.log('考试区域脚本会被屏蔽，已跳过');
          this.updateProgress(this.outside + 1, 0);
        } else {
          this.panel.log('非视频/批量/课件/考试，已跳过');
          this.updateProgress(this.outside + 1, 0);
        }
        if (this.shouldStop) return;
      }
    }

    async autoSlide() {
      const frequency = Math.floor((this.outside + 1) / 20) + 1;
      for (let i = 0; i < frequency; i++) {
        Utils.scrollToBottom('.viewContainer');
        await Utils.sleep(800);
      }
    }

    async handleVideo(course) {
      course.click();
      if (await this.waitForExternalHandoff(1500)) return;
      await Utils.sleep(3000);
      const progressNode = document.querySelector('.progress-wrap')?.querySelector('.text');
      const title = document.querySelector('.title')?.innerText || '视频';
      const isDeadline = document.querySelector('.box')?.innerText.includes('已过考核截止时间');
      if (isDeadline) this.panel.log(`${title} 已过截止，进度不再增加，将直接跳过`);
      Player.applySpeed();
      Player.mute();
      const stopObserve = Player.observePause(document.querySelector('video'));
      await Utils.poll(() => {
        Utils.dismissPopups();
        return isDeadline || Utils.isProgressDone(progressNode?.innerHTML);
      }, { interval: 5000, timeout: await Utils.getDDL() });
      stopObserve();
      this.updateProgress(this.outside + 1, 0);
      history.back();
      await Utils.sleep(1200);
    }

    async handleBatch(course, list) {
      const expandBtn = course.querySelector('.sub-info')?.querySelector('.gray')?.querySelector('span');
      if (!expandBtn) {
        this.panel.log('未找到批量展开按钮，跳过');
        this.updateProgress(this.outside + 1, 0);
        return;
      }
      expandBtn.click();
      await Utils.sleep(1200);
      const activities = list[this.outside]?.querySelector('.leaf_list__wrap')?.querySelectorAll('.activity__wrap') || [];
      let idx = this.inside;
      this.panel.log(`进入批量区，内部进度 ${idx}/${activities.length}`);
      while (idx < activities.length) {
        const item = activities[idx];
        if (!item) break;

        const tagText = item.querySelector('.tag')?.innerText || '';
        const tagHref = item.querySelector('.tag')?.querySelector('use')?.getAttribute('xlink:href') || '';
        const title = item.querySelector('h2')?.innerText || `第${idx + 1}项`;

        // 检查当前项目的完成状态
        const statusBox = item.querySelector('.statistics-box .aside');
        const statusText = statusBox?.innerText || '';
        const isCompleted = this.checkCompletionStatus(statusBox, statusText);

        if (isCompleted) {
          this.panel.log(`✅ ${title} 已完成，跳过`);
          idx++;
          this.updateProgress(this.outside, idx);
          continue;
        }

        if (tagText === '音频') {
          idx = await this.playAudioItem(item, title, idx);
        } else if (tagHref.includes('shipin')) {
          idx = await this.playVideoItem(item, title, idx);
        } else if (tagHref.includes('tuwen') || tagHref.includes('taolun')) {
          idx = await this.autoCommentItem(item, tagHref.includes('tuwen') ? '图文' : '讨论', idx);
        } else if (tagHref.includes('zuoye')) {
          idx = await this.handleHomework(item, idx);
        } else {
          this.panel.log(`类型未知，已跳过：${title}`);
          idx++;
          this.updateProgress(this.outside, idx);
        }
        if (this.shouldStop) return;
      }
      this.updateProgress(this.outside + 1, 0);
      await Utils.sleep(1000);
    }

    async playAudioItem(item, title, idx) {
      this.panel.log(`开始播放音频：${title}`);
      item.click();
      if (await this.waitForExternalHandoff()) return idx;
      await Utils.sleep(2500);
      Player.applyMediaDefault(document.querySelector('audio'));
      const progressNode = document.querySelector('.progress-wrap')?.querySelector('.text');
      await Utils.poll(() => {
        Utils.dismissPopups();
        return Utils.isProgressDone(progressNode?.innerHTML);
      }, { interval: 3000, timeout: await Utils.getDDL() });
      this.panel.log(`${title} 播放完成`);
      idx++;
      this.updateProgress(this.outside, idx);
      history.back();
      await Utils.sleep(1500);
      return idx;
    }

    async playVideoItem(item, title, idx) {
      this.panel.log(`开始播放视频：${title}`);
      item.click();
      if (await this.waitForExternalHandoff()) return idx;
      await Utils.sleep(2500);
      Player.applySpeed();
      Player.mute();
      const stopObserve = Player.observePause(document.querySelector('video'));
      const progressNode = document.querySelector('.progress-wrap')?.querySelector('.text');
      await Utils.poll(() => {
        Utils.dismissPopups();
        return Utils.isProgressDone(progressNode?.innerHTML);
      }, { interval: 3000, timeout: await Utils.getDDL() });
      stopObserve();
      this.panel.log(`${title} 播放完成`);
      idx++;
      this.updateProgress(this.outside, idx);
      history.back();
      await Utils.sleep(1500);
      return idx;
    }

    async autoCommentItem(item, typeText, idx) {
      this.panel.log(`开始处理${typeText}：${item.querySelector('h2')?.innerText || ''}`);
      item.click();
      await Utils.sleep(1200);

      // 检查是否开启自动评论功能
      const featureFlags = Store.getFeatureConf();
      if (!featureFlags.autoComment) {
        this.panel.log(`${typeText}已查看，但未开启自动回复功能`);
        idx++;
        this.updateProgress(this.outside, idx);
        history.back();
        await Utils.sleep(1000);
        return idx;
      }

      // 开启了自动评论功能，执行评论逻辑
      window.scrollTo(0, document.body.scrollHeight);
      await Utils.sleep(800);
      window.scrollTo(0, 0);
      const commentSelectors = ['#new_discuss .new_discuss_list .cont_detail', '.new_discuss_list dd .cont_detail', '.cont_detail.word-break'];
      let firstComment = '';
      for (let retry = 0; retry < 30 && !firstComment; retry++) {
        for (const sel of commentSelectors) {
          const list = document.querySelectorAll(sel);
          for (const node of list) {
            if (node?.innerText?.trim()) {
              firstComment = node.innerText.trim();
              break;
            }
          }
          if (firstComment) break;
        }
        if (!firstComment) await Utils.sleep(500);
      }
      if (!firstComment) {
        this.panel.log('未找到评论内容，跳过该项');
      } else {
        const input = document.querySelector('.el-textarea__inner');
        if (input) {
          input.value = firstComment;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          await Utils.sleep(800);
          const sendBtn = document.querySelector('.el-button.submitComment') ||
            document.querySelector('.publish_discuss .postBtn button') ||
            document.querySelector('.el-button--primary');
          if (sendBtn && !sendBtn.disabled && !sendBtn.classList.contains('is-disabled')) {
            sendBtn.click();
            this.panel.log(`已在${typeText}区发表评论`);
          } else {
            this.panel.log('发送按钮不可用或不存在');
          }
        } else {
          this.panel.log('未找到评论输入框，跳过');
        }
      }
      idx++;
      this.updateProgress(this.outside, idx);
      history.back();
      await Utils.sleep(1000);
      return idx;
    }

    async handleHomework(item, idx) {
      const featureFlags = Store.getFeatureConf();
      if (!featureFlags.autoAI) {
        this.panel.log('已关闭AI自动答题，跳过该项');
        idx++;
        this.updateProgress(this.outside, idx);
        return idx;
      }
      this.panel.log('进入作业，启动 OCR + AI');
      item.click();
      await Utils.sleep(1500);
      let i = 0;
      const maxRetry = 3; // 最大重试次数
      while (true) {
        const items = document.querySelectorAll('.subject-item.J_order');
        if (i >= items.length) {
          this.panel.log(`所有题目处理完毕，共 ${items.length} 题，准备交卷`);
          break;
        }
        const listItem = items[i];
        listItem.scrollIntoView({ behavior: 'smooth', block: 'center' });
        listItem.click();
        await Utils.sleep(1800);
        const disabled = document.querySelectorAll('.el-button.el-button--info.is-disabled.is-plain');
        if (disabled.length > 0) {
          this.panel.log(`第 ${i + 1} 题已完成，跳过...`);
          i++;
          continue;
        }
        const targetEl = document.querySelector('.item-type')?.parentElement || document.querySelector('.item-body');
        let optionCount = 0;
        const listContainer = targetEl?.querySelector('.list-inline.list-unstyled-radio') ||
          targetEl?.querySelector('.list-unstyled.list-unstyled-radio') ||
          targetEl?.querySelector('ul.list');
        if (listContainer) optionCount = listContainer.querySelectorAll('li').length;
        const ocrResult = await Solver.recognize(targetEl);
        if (ocrResult && ocrResult.length > 5) {
          let retryCount = 0;
          let success = false;
          while (retryCount < maxRetry && !success) {
            try {
              if (retryCount > 0) {
                this.panel.log(`🔄 第 ${i + 1} 题重试 ${retryCount}/${maxRetry}...`);
              }
              panel.log('🤖 请求 AI 获取答案...');
              const aiText = await Solver.askAI(ocrResult, optionCount);
              await Solver.autoSelectAndSubmit(aiText, targetEl);
              success = true;
            } catch (err) {
              retryCount++;
              this.panel.log(`AI 答题失败：${err}`);
              if (retryCount < maxRetry) {
                this.panel.log(`等待 5 秒后重试...`);
                await Utils.sleep(5000);
              } else {
                this.panel.log(`⚠️ 第 ${i + 1} 题重试 ${maxRetry} 次后仍失败，跳过`);
              }
            }
          }
        }
        await Utils.sleep(1500);
        i++;
      }
      idx++;
      this.updateProgress(this.outside, idx);
      history.back();
      await Utils.sleep(1200);
      return idx;
    }

    async handleClassroom(course) {
      this.panel.log('进入课堂模式...');
      course.click();
      await Utils.sleep(5000);
      const iframe = document.querySelector('iframe.lesson-report-mobile');
      if (!iframe || !iframe.contentDocument) {
        this.panel.log('未找到课堂 iframe，跳过');
        this.updateProgress(this.outside + 1, 0);
        return;
      }
      const video = iframe.contentDocument.querySelector('video');
      const audio = iframe.contentDocument.querySelector('audio');
      if (video) {
        Player.applyMediaDefault(video);
        await Player.waitForEnd(video);
      }
      if (audio) {
        Player.applyMediaDefault(audio);
        await Player.waitForEnd(audio);
      }
      this.updateProgress(this.outside + 1, 0);
      history.go(-1);
      await Utils.sleep(1200);
    }

    // 等待课件视频播放完毕；播放器被关闭（弹窗关闭/元素销毁）时自动重新打开
    async waitCoursewareVideo() {
      return Courseware.waitVideo(this.panel);
    }

    async handleCourseware(course) {
      const tableData = course.parentNode?.parentNode?.parentNode?.__vue__?.tableData;
      const deadlinePassed = (tableData?.deadline || tableData?.end) ? (tableData.deadline < Date.now() || tableData.end < Date.now()) : false;
      if (deadlinePassed) {
        this.panel.log(`${course.querySelector('h2')?.innerText || '课件'} 已结课，跳过`);
        this.updateProgress(this.outside + 1, 0);
        return;
      }
      course.click();
      await Utils.sleep(3000);

      const classType = document.querySelector('.el-card__header')?.innerText || '';
      const className = document.querySelector('.dialog-header')?.firstElementChild?.innerText || '课件';
      let handled = false;
      if (Courseware.isPptContext(`${classType} ${className}`)) {
        const played = await Courseware.play(className, this.panel);
        if (played) {
          handled = true;
          const videosOk = await Courseware.playVideos(this.panel);
          if (videosOk) {
            this.panel.log(`${className} 已播放完毕`);
          } else {
            this.panel.warn(`${className} 内含视频未全部播放完成`);
          }
        }
      }
      if (!handled) {
        const videoBox = document.querySelector('.video-box');
        if (videoBox) {
          handled = true;
          videoBox.click();
          await Utils.sleep(1800);
          await this.waitCoursewareVideo();
          this.panel.log(`${className} 视频播放完毕`);
        }
      }
      if (!handled) {
        this.panel.log(`${className} 未识别到可翻阅的 PPT 或课件视频，已跳过`);
      }
      this.updateProgress(this.outside + 1, 0);
      history.back();
      await Utils.sleep(1000);
    }
  }

  // ---- pro/lms 旧版（仅做转发） ----
  class ProOldRunner {
    constructor(panel) {
      this.panel = panel;
    }
    run() {
      this.panel.log('准备打开新标签页...');
      const leafDetail = document.querySelectorAll('.leaf-detail');
      let classCount = Store.getProClassCount() - 1;
      while (leafDetail[classCount] && !leafDetail[classCount].firstChild.querySelector('i').className.includes('shipin')) {
        classCount++;
        Store.setProClassCount(classCount + 1);
        this.panel.log('课程不属于视频，已跳过');
      }
      leafDetail[classCount]?.click();
    }
  }

  // ---- pro/lms 新版（主要逻辑） ----
  class ProNewRunner {
    constructor(panel) {
      this.panel = panel;
    }
    async run() {
      preventScreenCheck();
      let classCount = Store.getProClassCount();
      while (true) {
        this.panel.log(`准备播放第 ${classCount} 集...`);
        await Utils.sleep(2000);
        const className = document.querySelector('.header-bar')?.firstElementChild?.innerText || '';
        const classType = document.querySelector('.header-bar')?.firstElementChild?.firstElementChild?.getAttribute('class') || '';
        const classStatus = document.querySelector('#app > div.app_index-wrapper > div.wrap > div.viewContainer.heightAbsolutely > div > div > div > div > section.title')?.lastElementChild?.innerText || '';
        const isPptUnit = /(?:ppt|pptx?|kejian|courseware|wendang|pdf|slides?)/i.test(classType)
          || Courseware.getRoots().some(root => Boolean(root.querySelector(Courseware.strongViewerSelector)));
        if (isPptUnit && !classStatus.includes('已读') && !classStatus.includes('100%')) {
          this.panel.log(`检测到 PPT 课件，开始翻阅：${className || '课件'}`);
          const played = await Courseware.play(className || '课件', this.panel);
          if (played) {
            const videosOk = await Courseware.playVideos(this.panel);
            if (!videosOk) this.panel.warn(`${className || '课件'} 内含视频未全部播放完成`);
            this.panel.log(`${className || '课件'} 已翻阅完毕`);
          } else {
            this.panel.warn(`${className || '课件'} 未识别到可翻阅的 PPT 页面`);
            await Utils.sleep(2000);
          }
        } else if (classType.includes('tuwen') && !classStatus.includes('已读')) {
          this.panel.log(`正在阅读：${className}`);
          await Utils.sleep(2000);
        } else if (classType.includes('taolun')) {
          this.panel.log(`讨论区暂不自动发帖，${className}`);
          await Utils.sleep(2000);
        } else if (classType.includes('shipin') && !classStatus.includes('100%')) {
          this.panel.log(`2s 后开始播放：${className}`);
          await Utils.sleep(2000);
          let statusTimer;
          let videoTimer;
          try {
            statusTimer = setInterval(() => {
              const status = document.querySelector('#app > div.app_index-wrapper > div.wrap > div.viewContainer.heightAbsolutely > div > div > div > div > section.title')?.lastElementChild?.innerText || '';
              if (status.includes('100%') || status.includes('99%') || status.includes('98%') || status.includes('已完成')) {
                this.panel.log(`${className} 播放完毕`);
                clearInterval(statusTimer);
                statusTimer = null;
              }
            }, 200);

            const videoWaitStart = Date.now();
            videoTimer = setInterval(() => {
              const video = document.querySelector('video');
              if (video) {
                setTimeout(() => {
                  Player.applySpeed();
                  Player.mute();
                  Player.observePause(video);
                }, 2000);
                clearInterval(videoTimer);
                videoTimer = null;
              } else if (Date.now() - videoWaitStart > 20000) {
                location.reload();
              }
            }, 5000);

            await Utils.sleep(8000);
            await Utils.poll(() => {
              const status = document.querySelector('#app > div.app_index-wrapper > div.wrap > div.viewContainer.heightAbsolutely > div > div > div > div > section.title')?.lastElementChild?.innerText || '';
              return status.includes('100%') || status.includes('99%') || status.includes('98%') || status.includes('已完成');
            }, { interval: 1000, timeout: await Utils.getDDL() });
          } finally {
            if (statusTimer) clearInterval(statusTimer);
            if (videoTimer) clearInterval(videoTimer);
          }
        } else if (classType.includes('zuoye')) {
          this.panel.log(`进入作业：${className}（暂无自动答题）`);
          await Utils.sleep(2000);
        } else if (classType.includes('kaoshi')) {
          this.panel.log(`进入考试：${className}（不会自动答题）`);
          await Utils.sleep(2000);
        } else if (classType.includes('ketang')) {
          this.panel.log(`进入课堂：${className}（暂无自动功能）`);
          await Utils.sleep(2000);
        } else {
          this.panel.log(`已看过：${className}`);
          await Utils.sleep(2000);
        }
        this.panel.log(`第 ${classCount} 集播放完毕`);
        classCount++;
        Store.setProClassCount(classCount);
        const nextBtn = document.querySelector('.btn-next');
        if (nextBtn) {
          const event1 = new Event('mousemove', { bubbles: true });
          event1.clientX = 9999;
          event1.clientY = 9999;
          nextBtn.dispatchEvent(event1);
          nextBtn.dispatchEvent(new Event('click'));
        } else {
          localStorage.removeItem(Config.storageKeys.proClassCount);
          this.panel.log('课程播放完毕 🎉');
          Store.clearPendingAutoStart();
          this.panel.resetStartButton('开始刷课');
          break;
        }
      }
    }
  }

  // ---- ai-workspace 新版学习空间 ----
  class AiWorkspaceRunner {
    constructor(panel) {
      this.panel = panel;
    }

    getExerciseQuestionLabel(root) {
      const tabs = AiWorkspace.getExerciseQuestionTabs(root);
      const active = tabs.find(tab => /active|current|selected|is-active/.test(tab.className));
      return AiWorkspace.normalizeText(active?.innerText || '');
    }

    // 获取要跳转回去的目标地址
    getReturnUrl() {
      const pending = Store.getPendingAutoStart();
      const route = AiWorkspace.getRoute();
      if (!pending || !route) return '';
      if (pending.classroomId !== route.classroomId) return '';
      console.log(`returnUrl:${pending.returnUrl}`)
      return pending.returnUrl || '';
    }

    async autoSelect() {
      // 进入ai - workspace的方式有两种：可以处理两种不同的逻辑，增加兼容性
      const returnUrl = this.getReturnUrl()
      // 1. 从传统的 v2 - pro / lms 的目录新开标签页进入（开始刷课）的
      if (returnUrl) {
        await this.returnToSource(returnUrl)
      } else {
        // 2. 直接从ai - workspac页面进入（开始刷课）的
        this.panel.log("检测到是从ai - workspac页面点击开始刷课");
        this.source = AiWorkspace.getAllScourse(); // 得到课程列表
        this.activateIndex = Array.from(this.source).findIndex(el => el.firstChild.classList.contains("is-active")) // 现在正在刷第几个（从0开始）
        await this.handleNext(this.activateIndex + 1)
      }
    }

    // 获取父窗口对象 window.opener
    getSourceWindow() {
      try {
        if (!window.opener || window.opener.closed) return null;
        if (window.opener.location.origin !== location.origin) return null;
        return window.opener;
      } catch (_) {
        return null;
      }
    }

    async returnToSource(returnUrl) {
      if (StopGate.isStopped()) return false;
      this.panel.log('媒体播放完成，返回课程目录页继续匹配');
      // 平台已确认课件进度时无需盲等；其它目标页才留出心跳/上报时间
      await Utils.sleep(this.nativeReportAcknowledged ? 500 : 3500);
      if (StopGate.isStopped()) return false;
      const sourceWindow = this.getSourceWindow();
      console.log(sourceWindow);
      if (sourceWindow) {
        try {
          sourceWindow.location.href = returnUrl;
          sourceWindow.focus();
          window.close();
          return true;
        } catch (e) {
          console.error("跳转父窗口异常", e);
        }
      }
      // 从“未完成”列表是在当前标签页整页跳转进来的，没有 window.opener，需在当前页返回目录
      if (returnUrl && location.href !== returnUrl) {
        this.panel.log('当前标签页返回课程目录或未完成列表继续');
        location.href = returnUrl;
        return true;
      }
      return false;
    }

    async handleCourseware(route) {
      const title = AiWorkspace.getActiveLeafTitle()
        || document.querySelector('.learning-space-control-unit .unit-title, .header-title, .course-title, .courseware-title')?.innerText?.trim()
        || `课件 ${route.leafId}`;
      this.panel.log(`检测到 PPT 课件：${title}`);
      const played = await Courseware.play(title, this.panel);
      if (StopGate.isStopped()) return false;
      if (!played) {
        this.panel.warn(`${title} 未识别到可翻阅的 PPT 页面`);
        return false;
      }
      const videosOk = await Courseware.playVideos(this.panel);
      if (StopGate.isStopped()) return false;
      if (!videosOk) {
        this.panel.warn(`${title} 内含视频未全部播放完成`);
        return false;
      }
      const progressConfirmed = await Courseware.finish(this.panel);
      if (StopGate.isStopped()) return false;
      if (!progressConfirmed) return false;
      this.panel.log(`${title} 课件处理完成`);
      return true;
    }

    async handleMedia(route) {
      Player.lastFastCompletion = false;
      const title = AiWorkspace.getActiveLeafTitle() || `${route.type} ${route.leafId}`;
      if (StopGate.isStopped()) return false;
      this.panel.log(`检查当前媒体：${title}`);
      const ready = await Utils.poll(() => Boolean(AiWorkspace.getMedia()), { interval: 500, timeout: 20000 });
      let media = AiWorkspace.getMedia();
      if (StopGate.isStopped()) return false;
      if (!ready || !media) {
        this.panel.log('未找到视频/音频元素，停止当前轮次');
        return false;
      }

      media.loop = false;
      // 先读平台显示的完成度：已经完成就跳过，避免强制重看已看完的视频
      const entryProgress = AiWorkspace.readMediaProgress(media);
      if (entryProgress?.done) {
        Player.lastFastCompletion = true;
        this.panel.log(`⏭️ 已完成，跳过重播：${title}（${entryProgress.text}）`);
        return true;
      }

      const duration = Number(media.duration);
      const entryTime = Number(media.currentTime) || 0;
      const alreadyAtEnd = media.ended
        || (Number.isFinite(duration) && duration > 1 && entryTime >= duration - 0.75);
      if (alreadyAtEnd) {
        this.panel.log(`视频已在结尾，不从头重播，等待平台进度确认：${title}`);
        const confirmed = await AiWorkspace.waitForMediaProgressDone(media, 8000);
        if (StopGate.isStopped()) return false;
        if (confirmed) {
          Player.lastFastCompletion = true;
          this.panel.log(`✅ 平台已确认完成，不重复播放：${title}`);
          return true;
        } else {
          const latestProgress = AiWorkspace.readMediaProgress(media);
          this.panel.warn(latestProgress && !latestProgress.done
            ? `视频已在结尾，但平台进度仍为「${latestProgress.text}」，不按成功处理，也不从头重播`
            : '视频已在结尾，但无法确认平台进度，不按成功处理，也不从头重播');
          return false;
        }
      }

      // 页面把进度重置到 0 时，依据平台显示的百分比恢复到已有进度，不从头重播
      const resumeAt = AiWorkspace.getMediaResumePosition(media, entryProgress);
      if (resumeAt > entryTime + 1) {
        try {
          media.currentTime = resumeAt;
          this.panel.log(`根据平台进度 ${entryProgress.percent}% 从 ${Math.floor(resumeAt)} 秒续播，不从头重播`);
        } catch (_) { }
      } else if (entryTime > 1) {
        this.panel.log(`从 ${Math.floor(entryTime)} 秒继续播放，不从头重播`);
      }

      const playbackState = { completed: false };
      const shouldResume = () => !playbackState.completed && !StopGate.isStopped();
      let stopObserve = () => { };
      let resolveEnded;
      const endedPromise = new Promise(resolve => {
        resolveEnded = resolve;
      });
      const onEnded = () => {
        playbackState.completed = true;
        resolveEnded(true);
      };
      media.addEventListener('ended', onEnded);
      let stopKeepAlive = () => { };
      try {
        let startTime = Number(media.currentTime || 0);
        if (media.tagName.toLowerCase() === 'video') {
          Player.applySpeed();
          Player.mute();
          stopObserve = Player.observePause(media, shouldResume);
        } else {
          Player.applyMediaDefault(media);
        }
        stopKeepAlive = AiWorkspace.keepAlive(shouldResume);
        this.panel.log(`已接管播放器：${media.tagName.toLowerCase()}，目标倍速 ${Config.playbackRate}x，静音开启`);

        const started = await Utils.poll(() => {
          const currentMedia = AiWorkspace.getMedia();
          if (currentMedia) media = currentMedia;
          if (!media) return false;
          if (media.ended) return true;
          const currentTime = Number(media.currentTime || 0);
          return currentTime > startTime + 0.25
            || (!media.paused && currentTime > startTime + 0.05)
            || Player.isNearEnd(media, 0.5);
        }, { interval: 300, timeout: 15000 });
        if (StopGate.isStopped()) return false;
        if (!started) {
          this.panel.log('未确认到视频实际开始播放，停止当前轮次');
          return false;
        }
        startTime = Number(media.currentTime || 0);

        const done = await Promise.race([
          endedPromise,
          Utils.poll(() => {
            if (playbackState.completed) return true;
            const currentMedia = AiWorkspace.getMedia();
            if (currentMedia) media = currentMedia;
            if (AiWorkspace.isPlayerDone(media, { startTime, minPlayedDelta: 3 })) {
              playbackState.completed = true;
              return true;
            }
            return false;
          }, { interval: 1000, timeout: await Utils.getDDL(media) })
        ]);
        playbackState.completed = true;
        if (StopGate.isStopped()) return false;
        if (!done) {
          this.panel.log('等待播放完成超时，停止当前轮次');
          return false;
        }

        // 播到结尾后等平台页面自己显示完成，不再立刻退出后从头重播
        const confirmed = await AiWorkspace.waitForMediaProgressDone(media, 8000);
        if (StopGate.isStopped()) return false;
        if (confirmed) {
          Player.lastFastCompletion = true;
          this.panel.log(`✅ 平台进度已确认完成：${title}`);
        } else {
          const latestProgress = AiWorkspace.readMediaProgress(media);
          if (latestProgress && !latestProgress.done) {
            this.panel.warn(`媒体已播到结尾，但页面进度仍为「${latestProgress.text}」，不按成功处理，也不强行重播`);
            return false;
          } else {
            this.panel.log('媒体已自然播完，交由未完成列表核对记录');
          }
        }
      } finally {
        media.removeEventListener('ended', onEnded);
        stopObserve();
        stopKeepAlive();
      }

      this.panel.log(`${title} 播放完成`);
      return true;
    }

    async solveExerciseQuestion(root, label = '') {
      const questionRoot = AiWorkspace.getExerciseQuestionBody(root);
      if (!questionRoot) {
        this.panel.log('未找到题目容器，停止当前轮次');
        return false;
      }
      if (AiWorkspace.isExerciseAnswered(questionRoot)) {
        this.panel.log(`${label || '当前题目'} 已完成，跳过`);
        return true;
      }

      const listContainer = questionRoot.querySelector('.list-inline.list-unstyled-radio')
        || questionRoot.querySelector('.list-unstyled.list-unstyled-radio')
        || questionRoot.querySelector('.list-unstyled')
        || questionRoot.querySelector('ul.list')
        || questionRoot.querySelector('[class*="option-list"]')
        || questionRoot.querySelector('[class*="answer-list"]')
        || questionRoot.querySelector('ul')
        || questionRoot.querySelector('[role="radiogroup"]');
      const optionCount = listContainer
        ? listContainer.querySelectorAll('li, .option-item, .answer-item, [class*="option-item"], [class*="answer-item"]').length
        : 0;
      if (!optionCount) {
        this.panel.log(`${label || '当前题目'} 未找到选项，跳过`);
        return false;
      }

      const ocrResult = await Solver.recognize(questionRoot);
      if (!ocrResult || ocrResult.length <= 5) {
        this.panel.log(`${label || '当前题目'} OCR 结果过短，跳过`);
        return false;
      }

      const maxRetry = 3;
      for (let retryCount = 0; retryCount < maxRetry; retryCount++) {
        try {
          if (retryCount > 0) this.panel.log(`${label || '当前题目'} 重试 ${retryCount}/${maxRetry - 1}`);
          this.panel.log('🤖 请求 AI 获取答案...');
          const aiText = await Solver.askAI(ocrResult, optionCount);
          await Solver.autoSelectAndSubmit(aiText, questionRoot);
          await Utils.sleep(1200);
          return true;
        } catch (err) {
          this.panel.log(`AI 答题失败：${err}`);
          if (retryCount < maxRetry - 1) await Utils.sleep(5000);
        }
      }
      return false;
    }

    async advanceExerciseQuestion(root, previousFingerprint = '') {
      const currentRoot = AiWorkspace.getExerciseContainer() || root;
      const nextBtn = AiWorkspace.getExerciseActionButton(currentRoot, /下一题|下一道|下一步/);
      if (!nextBtn) return false;
      nextBtn.click();
      return Utils.poll(() => {
        const latestRoot = AiWorkspace.getExerciseContainer() || currentRoot;
        const questionRoot = AiWorkspace.getExerciseQuestionBody(latestRoot);
        const fingerprint = AiWorkspace.normalizeText(questionRoot?.innerText || '').slice(0, 120);
        return fingerprint && fingerprint !== previousFingerprint;
      }, { interval: 500, timeout: 5000 });
    }

    async handleExercise(route) {
      const featureFlags = Store.getFeatureConf();
      if (!featureFlags.autoAI) {
        this.panel.log('已关闭 AI 自动答题，作业将直接跳过');
        return true;
      }

      const ready = await Utils.poll(() => Boolean(AiWorkspace.getExerciseContainer()), { interval: 500, timeout: 20000 });
      const root = AiWorkspace.getExerciseContainer();
      if (!ready || !root) {
        this.panel.log('未找到作业容器，停止当前轮次');
        return false;
      }

      this.panel.log(`开始处理作业：${AiWorkspace.getActiveLeafTitle() || route.leafId}`);
      const tabs = AiWorkspace.getExerciseQuestionTabs(root);
      if (tabs.length) {
        this.panel.log(`检测到题目索引 ${tabs.length} 个，按题号顺序作答`);
        for (let i = 0; i < tabs.length; i++) {
          const currentRoot = AiWorkspace.getExerciseContainer() || root;
          const currentTabs = AiWorkspace.getExerciseQuestionTabs(currentRoot);
          const currentTab = currentTabs[i];
          if (!currentTab) break;
          currentTab.click();
          await Utils.sleep(1200);
          await this.solveExerciseQuestion(AiWorkspace.getExerciseContainer() || currentRoot, `第 ${i + 1} 题`);
        }
        return true;
      }

      this.panel.log('未找到题号列表，尝试只处理当前题并按下一题推进');
      let previousFingerprint = '';
      for (let i = 0; i < 20; i++) {
        const currentRoot = AiWorkspace.getExerciseContainer() || root;
        const questionRoot = AiWorkspace.getExerciseQuestionBody(currentRoot);
        const fingerprint = AiWorkspace.normalizeText(questionRoot?.innerText || '').slice(0, 120);
        if (!fingerprint) break;
        if (i > 0 && fingerprint === previousFingerprint) break;
        await this.solveExerciseQuestion(currentRoot, this.getExerciseQuestionLabel(currentRoot) || `第 ${i + 1} 题`);
        previousFingerprint = fingerprint;
        const moved = await this.advanceExerciseQuestion(currentRoot, fingerprint);
        if (!moved) break;
      }
      return true;
    }

    // 直接在ai-workspace页面处理课程的逻辑
    async handleNext(count) {
      if (count >= this.source.length) {
        this.panel.log('课程刷完啦 🎉');
        this.panel.resetStartButton('刷完啦~');
        Store.clearPendingAutoStart();
        return;
      }
      this.source[count].firstChild.click();
      await Utils.sleep(2000);
      await this.run(false)
    }

    async run(preventScreenCheckSwitch = true) {
      // 仅开启一次防切屏
      if (StopGate.isStopped()) return;
      this.nativeReportAcknowledged = false;
      Courseware.lastNativeReportAcknowledged = false;
      Player.lastFastCompletion = false;
      if (preventScreenCheckSwitch) preventScreenCheck();
      const route = AiWorkspace.getRoute();
      if (!route) {
        this.panel.log('当前页面已离开 ai-workspace/lms-graph');
        return;
      }
      if (!route.leafId) {
        this.panel.log('未能识别当前知识点');
        return;
      }
      const coursewareRoots = Courseware.getRoots();
      const hasPptViewer = coursewareRoots.some(root => Boolean(root.querySelector(Courseware.strongViewerSelector)))
        || Boolean(Courseware.findEntryButton(coursewareRoots));
      let ok = false;
      let targetCompleted = false;
      const routeType = String(route.type || '').toLowerCase();
      if (routeType === 'video' || routeType === 'audio') {
        ok = await this.handleMedia(route);
        targetCompleted = ok;
      } else if (routeType === 'exercise') {
        ok = await this.handleExercise(route);
        targetCompleted = ok;
      } else if (
        Courseware.isPptRouteType(routeType)
        || hasPptViewer
        || (
          !/^(?:exercise|homework|zuoye|exam|quiz|kaoshi|forum|taolun|discussion|document|tuwen|article|graph|reading|audio|video|shipin|yinpin)$/i.test(route.type)
          && Courseware.isPptContext(route.type)
        )
      ) {
        ok = await this.handleCourseware(route);
        targetCompleted = ok;
      } else if (/^(?:classroom|lesson|live|zhibo|recording)$/i.test(routeType)) {
        // “课堂/回放”在部分版本里是独立路由，播放器可能位于同源 iframe 内
        this.panel.log(`检测到课堂/直播回放类型，尝试按媒体接管：${routeType}`);
        ok = await this.handleMedia(route);
        targetCompleted = ok;
      } else {
        this.panel.log(`当前类型为 ${route.type}，当前暂不自动处理此类型，自动跳过`);
        await Utils.sleep(2000);
        ok = true;
      }
      if (StopGate.isStopped()) {
        this.panel.log('已停止，取消后续任务');
        return;
      }
      this.nativeReportAcknowledged = Boolean(targetCompleted && (Courseware.lastNativeReportAcknowledged || Player.lastFastCompletion));
      Store.markUnfinishedTargetResult(targetCompleted);
      if (!ok) this.panel.warn('(当前单元可能已完成或未处理成功)，即将跳过开始下一个');
      // 继续下一个
      await this.autoSelect()
    }
  }

  // ---- 路由 ----
  function start() {
    // ---- ai-workspace获取课程根目录信息并保存（处理完一个课程重定向到根目录） ----
    const classroomId = Utils.getCurrentClassroomId();
    const returnUrl = Utils.returnUrl()
    const activeQueue = Store.getUnfinishedQueue();
    if (activeQueue?.current) {
      // 目标页可能是脚本未见过的新路由；保留进入前写入的班级与返回地址，不被目标页解析结果覆盖
      Store.setPendingAutoStart(activeQueue.classroomId || classroomId, activeQueue.listUrl || returnUrl);
    } else {
      Store.setPendingAutoStart(classroomId, returnUrl);
    }
    const aiRoute = AiWorkspace.getRoute();
    if (aiRoute) {
      panel.log(`正在匹配处理逻辑：ai-workspace/lms-graph/${aiRoute.type}`);
      new AiWorkspaceRunner(panel).run();
      return;
    }
    // ---- ai-workspace end
    if (Utils.isUnfinishedStudyPage()) {
      panel.log('正在匹配处理逻辑：未完成学习列表');
      new UnfinishedRunner(panel).run();
      return;
    }
    if (activeQueue?.current) {
      panel.log(`正在匹配处理逻辑：未完成队列目标页（${location.pathname}）`);
      new QueuedContentRunner(panel).run();
      return;
    }
    // 新版课程主页（学习日志/学习内容/未完成等页签）不再使用旧版 .logs-list，直接进入未完成队列
    if (/^\/v2\/web\/studentLog\/[^/]+/.test(location.pathname) && !document.querySelector('.logs-list')) {
      panel.log('检测到新版课程主页，切换到“未完成”页签开始逐项处理');
      location.replace(Utils.getUnfinishedTabUrl());
      return;
    }
    const url = location.host;
    const path = location.pathname.split('/');
    const matchURL = `${url}${path[0]}/${path[1]}/${path[2]}`;
    panel.log(`正在匹配处理逻辑：${matchURL}`);
    if (matchURL.includes('yuketang.cn/v2/web') || matchURL.includes('gdufemooc.cn/v2/web')) {
      new V2Runner(panel).run();
    } else if (matchURL.includes('yuketang.cn/pro/lms') || matchURL.includes('gdufemooc.cn/pro/lms')) {
      if (document.querySelector('.btn-next')) {
        new ProNewRunner(panel).run();
      } else {
        new ProOldRunner(panel).run();
      }
    } else {
      panel.resetStartButton('开始刷课');
      panel.log('当前页面非刷课页面，应匹配 */v2/web/*、*/pro/lms/* 或 */ai-workspace/lms-graph/*');
    }
  }

  // ---- 启动 ----
  async function boot() {
    if (Utils.inIframe()) return;
    const host = unsafeWindow;
    // 同一页面只允许一个实例（重复导入/多个脚本管理器同时启用时不再出现抢跑和停不掉）
    if (host.__yktLocalAssistantBooted) return;
    host.__yktLocalAssistantBooted = true;
    await Utils.waitForMountTarget();
    try {
      panel = createPanel();
      panel.log(`雨课堂刷课助手 v${Config.version} 已加载`);
      panel.setStartHandler(start);
      const pendingAutoStart = Store.getPendingAutoStart();
      const currentClassroomId = Utils.getCurrentClassroomId();
      const activeQueue = Store.getUnfinishedQueue();
      // 只有用户在当前标签页亲手点过“开始刷课”才允许跨页面续跑；旧断点/旧恢复标记一律不自动启动
      const userArmed = Store.hasUserArmed();
      if (
        userArmed
        && (
          (Boolean(activeQueue?.current) && Store.hasQueueTabResume())
          || (
            pendingAutoStart
            && Utils.isSupportedLearningPage()
            && currentClassroomId
            && pendingAutoStart.classroomId === currentClassroomId
          )
        )
      ) {
        panel.log(activeQueue?.current && Store.hasQueueTabResume()
          ? '检测到未完成队列的断点，自动恢复当前任务'
          : `检测到跨页面跳转，自动恢复刷课：课堂 ${currentClassroomId}`);
        setTimeout(() => {
          if (!StopGate.isStopped()) panel.start();
        }, 1200);
      }
    } catch (err) {
      host.__yktLocalAssistantBooted = false;
      console.error('面板初始化失败:', err);
    }
  }

  boot();

})();
