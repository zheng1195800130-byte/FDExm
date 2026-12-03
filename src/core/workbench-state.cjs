'use strict';

const path = require('node:path');
const { displayProject, displayMaterials, countVisibleMaterials } = require('./file-display.cjs');
const { localDate, carryover } = require('./daily-desk.cjs');
const { workProject } = require('./daily-report.cjs');

const views = new Set(['overview', 'files', 'requirements', 'records', 'reports', 'codex', 'meetings', 'float']);
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const dates = values => [...new Set(values.filter(validDate))].sort().reverse();

function projectLabel({ id, name, stage, archivedAt }) {
  return { id, name, stage, archivedAt };
}

function dayStatus(day) {
  if (!day) return {};
  const { organizedAt, status, message, count, threadCount, unprocessedCount, unfinishedCount, captureWarning, partial } = day;
  return { organizedAt, status, message, count, threadCount, unprocessedCount, unfinishedCount, captureWarning, partial };
}

function includeVersion(view, project, request, date) {
  const versions = project.dailyHistory?.[date];
  if (!versions?.length) return;
  const selected = request.versions?.[`${project.id}:${date}`];
  const { id, records, report, digest, requirements, confirmations } = versions.find(version => version.id === selected) || versions.at(-1);
  const details = request.view === 'requirements' ? { requirements, confirmations }
    : request.view === 'reports' ? { records, report, digest } : { records };
  view.dailyVersions = { [date]: versions.map(({ id, number, savedAt, legacy }) => ({ id, number, savedAt, legacy })) };
  view.dailyHistory = { [date]: [{ id, ...details }] };
}

function projectView(project, settings, request, today) {
  const { id, name, stage, customer, sourceDir, devDir, artifactDir, indexArtifacts, nextAction, blocker,
    managementDir, lastScanAt, scanWarning, activeCycleId } = project;
  const codex = project.codex || {}, desk = project.dailyDesk || {}, days = desk.days || {};
  if (request.view === 'float' && ['memo', 'meetings'].includes(request.floatTab)) {
    return { id, name, stage, managementDir };
  }
  const recordsToday = project.records.filter(record => record.date === today);
  const visible = request.view === 'files' || request.view === 'float' ? displayMaterials(project, settings) : {};
  const view = { id, name, stage, customer, sourceDir, devDir, artifactDir, indexArtifacts, nextAction, blocker,
    managementDir, lastScanAt, scanWarning, activeCycleId, codex: { threadId: codex.threadId }, ...visible,
    materialCount: visible.files ? visible.files.filter(file => !file.hidden && !file.missing && !file.displayIgnored).length
      : countVisibleMaterials(project, settings) };
  if (request.view === 'float') return view;

  const current = workProject({ records: recordsToday, requirements: project.requirements });
  view.todayRecordCount = current.records.length;
  view.openRequirementCount = current.requirements.filter(item => item.status !== '已完成').length;
  view.dailyDesk = { days: { [today]: dayStatus(days[today]) } };

  if (request.view === 'overview') {
    view.pendingRequirementCount = current.requirements.filter(item => item.status === '待确认').length;
    view.confirmedTodayRecordCount = current.records.filter(record => record.confirmed).length;
    view.deliveries = project.deliveries;
    view.carryover = carryover(project, today);
    view.dailyDesk.overview = desk.overview;
    view.dailyDesk.overviewDate = desk.overviewDate;
    if (desk.overviewDate) view.dailyDesk.days[desk.overviewDate] = dayStatus(days[desk.overviewDate]);
    view.codex.dailySummaries = (codex.dailySummaries || []).filter(summary => summary.date === today)
      .map(({ date, updatedAt }) => ({ date, updatedAt, items: [] }));
  }

  if (request.view === 'records' || request.view === 'reports') {
    view.historyDates = dates([...project.records.map(record => record.date), ...project.reports.map(report => report.date),
      ...Object.keys(project.dailyHistory || {}), ...(codex.dailySummaries || []).map(summary => summary.date),
      ...Object.keys(days).filter(date => days[date].digest?.reportText)]);
  }

  if (request.view === 'records') {
    const start = validDate(request.startDate) ? request.startDate : '';
    const end = validDate(request.endDate) ? request.endDate : '';
    view.records = project.records.filter(record => (!start || record.date >= start) && (!end || record.date <= end));
    if (start && start === end) includeVersion(view, project, request, start);
  }

  if (request.view === 'reports' || request.view === 'codex') {
    const requestedDate = request.view === 'codex' ? request.codexDates?.[`${id}:${codex.threadId || ''}`] : request.date;
    const date = validDate(requestedDate) ? requestedDate : today;
    view.records = project.records.filter(record => record.date === date);
    view.codex.dailySummaries = (codex.dailySummaries || []).filter(summary => summary.date === date);
    view.codex.summaryDismissals = (codex.summaryDismissals || []).filter(item => item.date === date && item.threadId === codex.threadId);
    if (request.view === 'reports') {
      const digest = days[date]?.digest;
      view.dailyDesk.days[date] = { ...dayStatus(days[date]), digest: digest && { reportText: digest.reportText, workEvidenceVersion: digest.workEvidenceVersion } };
      view.reports = project.reports.filter(report => report.date === date);
      view.savedReportDates = dates(project.reports.map(report => report.date)).slice(0, 12);
      includeVersion(view, project, request, date);
    } else {
      view.dailyDesk.days[date] = dayStatus(days[date]);
      const rawDates = codex.history?.threadId === codex.threadId ? codex.history?.dates || [] : [];
      view.codexDates = dates([today, ...Object.keys(days), ...rawDates, ...(codex.dailySummaries || []).map(summary => summary.date)]);
    }
  }

  if (request.view === 'requirements') {
    const { requirements, requirementConfirmations, requirementsAfter, requirementsDateMode } = project;
    Object.assign(view, { requirements, requirementConfirmations, requirementsAfter, requirementsDateMode });
    view.requirementHistoryDates = Object.keys(project.dailyHistory || {});
    view.files = project.files.map(({ id, path, originalPath, name, kind, hidden, missing }) => ({ id, path, originalPath, name, kind, hidden, missing }));
    view.hasRequirementMaterials = countVisibleMaterials({ ...project, files: view.files.filter(file => ['原始资料', '补充资料'].includes(file.kind)) }, settings) > 0;
    const date = requirementsDateMode === 'all' ? '' : requirementsDateMode === 'date' ? requirementsAfter && localDate(requirementsAfter) : today;
    if (date) includeVersion(view, project, request, date);
  }

  return workProject(view);
}

function workbenchState(state, request, dataDir, today) {
  const { settings } = state;
  const active = state.projects.filter(project => !project.archivedAt);
  const archivedProjects = state.projects.filter(project => project.archivedAt).map(projectLabel);
  const withFolder = project => ({ ...project, managementDir: path.join(dataDir, 'projects', project.id) });
  if (!views.has(request.view)) {
    return { ...state, archivedProjects, projects: active.map(project => ({
      ...displayProject(withFolder(project), settings.materialDisplay), carryover: carryover(project, today),
    })) };
  }
  const selected = active.find(project => project.id === settings.activeProjectId) || active[0];
  const projects = active.map(project => project === selected
    ? projectView(withFolder(project), settings.materialDisplay, request, today) : projectLabel(project));
  return { settings: { activeProjectId: settings.activeProjectId }, projects, archivedProjects };
}

module.exports = { workbenchState };
