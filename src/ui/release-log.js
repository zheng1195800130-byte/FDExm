import { esc, icon } from './shared.js';

const categoryStyle = new Map([['新功能', 'feature'], ['优化提升', 'improvement'], ['问题修复', 'fix']]);
const openByProject = new Map();

function dateLabel(date) {
  const [year, month, day] = date.split('-');
  return `${year}年${Number(month)}月${Number(day)}日`;
}

export function releaseLogMarkup(log, projectId) {
  const releases = log?.releases || [];
  const previous = openByProject.get(projectId);
  const counts = releases.reduce((sum, release) => sum + release.changes.length, 0);
  const warning = log?.unreadable ? `<p class="release-warning" role="status">${log.unreadable} 份日志无法读取。</p>` : '';
  const message = log?.status === 'error' ? log.message : log?.status === 'unconfigured' ? '尚未配置 Obsidian 更新日志目录。' : '暂无已同步的版本记录。';
  return `<section class="panel project-release-log" aria-labelledby="project-release-heading">
    <div class="release-log-head">
      <div><h2 id="project-release-heading">产品更新日志</h2>${releases.length ? `<p>${releases.length} 个版本 · ${counts} 项改动</p>` : ''}</div>
      <button id="release-log-refresh" class="btn small" data-action="refresh-release-log" type="button">${icon('refresh', 15)}刷新</button>
    </div>
    ${warning}
    ${releases.length ? `<ol class="release-timeline">${releases.map((release, index) => {
      const open = previous?.get(release.version) ?? index === 0;
      return `<li class="release-entry${index === 0 ? ' release-latest' : ''}">
        <details data-release-version="${esc(release.version)}" ${open ? 'open' : ''}>
          <summary>
            <span class="release-version">v${esc(release.version)}</span>
            ${index === 0 ? '<span class="release-latest-label">最新版本</span>' : ''}
            <time datetime="${esc(release.date)}">${esc(dateLabel(release.date))}</time>
            ${release.changes.length ? `<button class="btn small release-copy" type="button" data-action="copy-release-log" data-version="${esc(release.version)}" aria-label="复制 v${esc(release.version)} 更新内容">${icon('copy', 15)}复制</button>` : ''}
            <span class="release-chevron" aria-hidden="true"></span>
          </summary>
          ${release.changes.length ? `<ul class="release-changes">${release.changes.map(change =>
            `<li><span class="release-category ${categoryStyle.get(change.category) || ''}">${esc(change.category)}</span><span>${esc(change.text)}</span></li>`).join('')}</ul>` : ''}
          ${release.deliveries.length ? `<details class="release-deliveries"><summary>交付记录</summary><ul>${release.deliveries.map(item => `<li>${esc(item)}</li>`).join('')}</ul></details>` : ''}
        </details>
      </li>`;
    }).join('')}</ol>` : `<p class="release-empty" role="status">${esc(message)}</p>`}
  </section>`;
}

export function bindReleaseLog(container, projectId) {
  container.querySelectorAll('[data-release-version]').forEach(panel => {
    panel.addEventListener('toggle', () => {
      if (!panel.isConnected) return;
      if (!openByProject.has(projectId)) openByProject.set(projectId, new Map());
      openByProject.get(projectId).set(panel.dataset.releaseVersion, panel.open);
    });
  });
}
