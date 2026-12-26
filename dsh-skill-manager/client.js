window.__ModuleLoader__.load({
  id: '@local/dsh-skill-manager',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const API_PATH = '/_dsh/skill-manager/api'
    const NS = 'local.skillManager'
    const PANEL_ID = 'skill-manager'
    const MAX_UPLOAD_FILES = 2000
    const MAX_UPLOAD_FILE_BYTES = 2 * 1024 * 1024
    const MAX_UPLOAD_TOTAL_BYTES = 8 * 1024 * 1024
    const LONG_DESCRIPTION = 200

    const en = {
      'panel': 'Skills',
      'title': 'Skill management',
      'summary': '{total} skills · {enabled} enabled',
      'coverage': 'Covering the global layer, {presets} presets, {workspaces} workspaces and {sessions} live sessions',
      'action.create': 'New skill',
      'action.import': 'Import',
      'action.refresh': 'Refresh',
      'action.retry': 'Retry',
      'action.cancel': 'Cancel',
      'action.close': 'Close',
      'separator.items': ', ',
      'separator.reasons': '; ',
      'search.label': 'Search skills',
      'search.placeholder': 'Search names and descriptions',
      'filter.source': 'Source filter',
      'filter.state': 'State filter',
      'source.all': 'All',
      'source.user': 'User',
      'source.project': 'Project',
      'source.bundled': 'Bundled',
      'source.other': 'Other',
      'state.all': 'All',
      'state.enabled': 'Enabled',
      'state.disabled': 'Disabled',
      'selection.all': 'Select all shown',
      'selection.count': '{count} selected',
      'selection.countHidden': '{count} selected ({hidden} not shown by the current filter)',
      'selection.none': 'Select skills to enable, disable or delete them together',
      'selection.enable': 'Enable',
      'selection.disable': 'Disable',
      'selection.delete': 'Delete',
      'selection.clear': 'Clear selection',
      'row.select': 'Select {name}',
      'row.toggle': 'Enable {name}',
      'row.detail': 'Details',
      'row.delete': 'Delete',
      'row.deleteNamed': 'Delete {name}',
      'row.expand': 'Show more',
      'row.collapse': 'Show less',
      'row.workspaces': 'Project: {names}',
      'row.visibleIn': 'Visible in: {names}',
      'scope.global': 'global',
      'scope.preset': 'preset {name}',
      'scope.presets': '{count} presets',
      'scope.session': 'live session',
      'scope.sessions': '{count} live sessions',
      'meta.noFile': 'No local file',
      'meta.readOnly.bundled': 'Bundled with the app: can be disabled, not deleted',
      'meta.readOnly.runtime': 'Registered at runtime by a plugin: cannot be deleted',
      'meta.readOnly.virtual': 'No local file: cannot be deleted',
      'badge.disabled': 'Disabled',
      'badge.missing': 'File missing',
      'badge.userOnly': 'User-invocable only',
      'list.loading': 'Loading skills…',
      'list.empty': 'No skills yet. Create one or import a folder.',
      'list.noMatches': 'No skills match the current filters.',
      'notice.enabled': 'Enabled {count} skills',
      'notice.disabled': 'Disabled {count} skills',
      'notice.deleted': 'Deleted {count} skills',
      'notice.created': 'Created {name}',
      'notice.imported': 'Imported {count} skills',
      'notice.none': 'Nothing to change',
      'notice.partial': '{count} did not complete: {reasons}',
      'notice.incomplete': 'Some skill directories could not be scanned; the list may be incomplete.',
      'notice.dismiss': 'Dismiss',
      'delete.title': 'Delete {count} skills?',
      'delete.titleNone': 'Delete skills?',
      'delete.description': 'The files of the selected skills are permanently removed. This cannot be undone.',
      'delete.skipped': 'Skipped, because they cannot be deleted: {names}',
      'delete.confirm': 'Delete',
      'delete.deleting': 'Deleting…',
      'detail.description': 'Description',
      'detail.whenToUse': 'When to use',
      'detail.path': 'File',
      'detail.model': 'Model-invocable',
      'detail.user': 'User-invocable',
      'detail.yes': 'Yes',
      'detail.no': 'No',
      'detail.content': 'SKILL.md',
      'detail.loading': 'Loading…',
      'detail.noContent': 'This skill has no readable local file.',
      'detail.truncated': 'The file is longer than what is shown here.',
      'create.title': 'New skill',
      'create.name': 'Name',
      'create.nameHint': 'Lowercase letters, digits and single hyphens, for example my-skill.',
      'create.description': 'Description',
      'create.descriptionHint': 'What the skill does and when it applies. The model reads this to decide whether to load it.',
      'create.whenToUse': 'When to use (optional)',
      'create.body': 'Instructions',
      'create.submit': 'Create',
      'create.submitting': 'Creating…',
      'import.title': 'Import skills',
      'import.tab.folder': 'Folder',
      'import.tab.files': 'Files',
      'import.tab.paste': 'Paste',
      'import.tab.url': 'Link',
      'import.folderHint': 'Choose a folder that holds a SKILL.md, or a folder of several skills. Imported skills are copied into your user skill directory.',
      'import.filesHint': 'Choose one or more Markdown files with name and description frontmatter.',
      'import.pasteHint': 'Paste the complete SKILL.md, frontmatter included.',
      'import.pastePlaceholder': '---\nname: my-skill\ndescription: What it does\n---\n\nInstructions',
      'import.urlHint': 'A direct link to a SKILL.md, or a GitHub blob or tree link.',
      'import.urlPlaceholder': 'https://raw.githubusercontent.com/…/SKILL.md',
      'import.chooseFolder': 'Choose folder…',
      'import.chooseFiles': 'Choose files…',
      'import.analyze': 'Analyze',
      'import.analyzing': 'Analyzing…',
      'import.found': '{count} skills found',
      'import.none': 'No importable skill was found.',
      'import.noFiles': 'No file was readable. Check the size limits.',
      'import.skipped': '{count} unrelated files were ignored.',
      'import.oversize': '{count} files were skipped because they are too large.',
      'import.selectAll': 'Select all',
      'import.overwrite': 'Overwrite skills that already exist',
      'import.conflict': 'Already exists',
      'import.files': '{count} files',
      'import.submit': 'Import selected ({count})',
      'import.submitting': 'Importing…',
      'import.urlSubmit': 'Import',
      'import.urlConfirm': 'Overwrite and import',
      'import.overwriteWarning': 'An existing skill with the same name is deleted and replaced. This cannot be undone.',
      'import.partial': 'Imported {imported}, {failed} failed: {reasons}',
      'error.forbidden': 'Only the local owner of DeepSeek Harness can manage skills.',
      'error.network': 'Could not reach DeepSeek Harness. Check that it is running, then try again.',
      'error.unauthorized': 'This page is no longer signed in to Harness. Refresh the page and try again.',
      'error.invalidRequest': 'The request was invalid.',
      'error.invalidName': 'The name must be lowercase words joined by single hyphens.',
      'error.invalidDescription': 'A description is required.',
      'error.exists': 'A skill with this name already exists.',
      'error.invalidUrl': 'Enter an http(s) link.',
      'error.fetchFailed': 'The download failed.',
      'error.missingFrontmatter': 'The file has no YAML frontmatter.',
      'error.missingName': 'The frontmatter has no name.',
      'error.missingDescription': 'The frontmatter has no description.',
      'error.notText': 'The file is not text.',
      'error.tooLarge': 'The file is too large.',
      'error.tooManyFiles': 'Too many files were selected.',
      'error.fileTooLarge': 'A file exceeds the 2 MB limit.',
      'error.importTooLarge': 'The selection exceeds the 8 MB import limit.',
      'error.invalidPath': 'A file path was not accepted.',
      'error.notFound': 'The skill no longer exists. Refresh the list.',
      'error.missing': 'The skill file is missing.',
      'error.notDeletable': 'This skill cannot be deleted.',
      'error.deleteFailed': 'The files could not be removed.',
      'error.writeFailed': 'The files could not be written.',
      'error.generic': 'Harness could not complete the operation. Try again.',
      'error.genericWith': 'Harness could not complete the operation: {message}',
    }

    const zh = {
      'panel': 'Skill',
      'title': 'Skill 管理',
      'summary': '共 {total} 个 Skill，已启用 {enabled} 个',
      'coverage': '已覆盖：全局层、{presets} 个预设、{workspaces} 个工作区、{sessions} 个活动会话',
      'action.create': '新建 Skill',
      'action.import': '导入',
      'action.refresh': '刷新',
      'action.retry': '重试',
      'action.cancel': '取消',
      'action.close': '关闭',
      'separator.items': '、',
      'separator.reasons': '；',
      'search.label': '搜索 Skill',
      'search.placeholder': '搜索名称或描述',
      'filter.source': '来源筛选',
      'filter.state': '状态筛选',
      'source.all': '全部',
      'source.user': '用户',
      'source.project': '项目',
      'source.bundled': '内置',
      'source.other': '其他',
      'state.all': '全部',
      'state.enabled': '已启用',
      'state.disabled': '已禁用',
      'selection.all': '全选当前列表',
      'selection.count': '已选 {count} 项',
      'selection.countHidden': '已选 {count} 项（其中 {hidden} 项不在当前列表）',
      'selection.none': '勾选多个 Skill 后，可一起启用、禁用或删除',
      'selection.enable': '启用',
      'selection.disable': '禁用',
      'selection.delete': '删除',
      'selection.clear': '取消选择',
      'row.select': '选择 {name}',
      'row.toggle': '启用 {name}',
      'row.detail': '详情',
      'row.delete': '删除',
      'row.deleteNamed': '删除 {name}',
      'row.expand': '展开',
      'row.collapse': '收起',
      'row.workspaces': '项目：{names}',
      'row.visibleIn': '可见于：{names}',
      'scope.global': '全局',
      'scope.preset': '预设 {name}',
      'scope.presets': '{count} 个预设',
      'scope.session': '当前会话',
      'scope.sessions': '{count} 个会话',
      'meta.noFile': '没有本地文件',
      'meta.readOnly.bundled': '随应用分发的内置 Skill：可禁用，不能删除',
      'meta.readOnly.runtime': '由插件在运行时注册：不能删除',
      'meta.readOnly.virtual': '没有本地文件：不能删除',
      'badge.disabled': '已禁用',
      'badge.missing': '文件缺失',
      'badge.userOnly': '仅用户可调用',
      'list.loading': '正在加载 Skill…',
      'list.empty': '还没有 Skill。可以新建，或导入一个文件夹。',
      'list.noMatches': '没有符合筛选条件的 Skill。',
      'notice.enabled': '已启用 {count} 个 Skill',
      'notice.disabled': '已禁用 {count} 个 Skill',
      'notice.deleted': '已删除 {count} 个 Skill',
      'notice.created': '已创建 {name}',
      'notice.imported': '已导入 {count} 个 Skill',
      'notice.none': '没有需要更改的 Skill',
      'notice.partial': '{count} 项未完成：{reasons}',
      'notice.incomplete': '部分 Skill 目录未能扫描，列表可能不完整。',
      'notice.dismiss': '关闭提示',
      'delete.title': '删除 {count} 个 Skill？',
      'delete.titleNone': '删除 Skill？',
      'delete.description': '所选 Skill 的文件会被永久删除，无法撤销。',
      'delete.skipped': '以下 Skill 不能删除，将被跳过：{names}',
      'delete.confirm': '删除',
      'delete.deleting': '正在删除…',
      'detail.description': '描述',
      'detail.whenToUse': '适用场景',
      'detail.path': '文件',
      'detail.model': '模型可调用',
      'detail.user': '用户可调用',
      'detail.yes': '是',
      'detail.no': '否',
      'detail.content': 'SKILL.md',
      'detail.loading': '正在加载…',
      'detail.noContent': '这个 Skill 没有可读取的本地文件。',
      'detail.truncated': '文件内容较长，这里只显示前面一部分。',
      'create.title': '新建 Skill',
      'create.name': '名称',
      'create.nameHint': '只能使用小写字母、数字和单个连字符，例如 my-skill。',
      'create.description': '描述',
      'create.descriptionHint': '说明这个 Skill 做什么、什么时候适用。模型靠它决定是否加载。',
      'create.whenToUse': '适用场景（可选）',
      'create.body': '指令内容',
      'create.submit': '创建',
      'create.submitting': '正在创建…',
      'import.title': '导入 Skill',
      'import.tab.folder': '文件夹',
      'import.tab.files': '文件',
      'import.tab.paste': '粘贴',
      'import.tab.url': '链接',
      'import.folderHint': '选择包含 SKILL.md 的文件夹，或包含多个 Skill 的文件夹。导入的 Skill 会复制到你的用户 Skill 目录。',
      'import.filesHint': '选择一个或多个带 name、description frontmatter 的 Markdown 文件。',
      'import.pasteHint': '粘贴完整的 SKILL.md，包含 frontmatter。',
      'import.pastePlaceholder': '---\nname: my-skill\ndescription: 做什么\n---\n\n指令内容',
      'import.urlHint': '可直接指向 SKILL.md 的链接，或 GitHub 的 blob、tree 链接。',
      'import.urlPlaceholder': 'https://raw.githubusercontent.com/…/SKILL.md',
      'import.chooseFolder': '选择文件夹…',
      'import.chooseFiles': '选择文件…',
      'import.analyze': '解析',
      'import.analyzing': '正在解析…',
      'import.found': '发现 {count} 个 Skill',
      'import.none': '没有找到可导入的 Skill。',
      'import.noFiles': '没有可读取的文件，请检查大小限制。',
      'import.skipped': '已忽略 {count} 个无关文件。',
      'import.oversize': '有 {count} 个文件因过大被跳过。',
      'import.selectAll': '全选',
      'import.overwrite': '覆盖已存在的同名 Skill',
      'import.conflict': '已存在',
      'import.files': '{count} 个文件',
      'import.submit': '导入所选（{count}）',
      'import.submitting': '正在导入…',
      'import.urlSubmit': '导入',
      'import.urlConfirm': '覆盖并导入',
      'import.overwriteWarning': '已有的同名 Skill 会被删除并替换，无法撤销。',
      'import.partial': '已导入 {imported} 个，{failed} 个失败：{reasons}',
      'error.forbidden': '只有 DeepSeek Harness 的本地所有者可以管理 Skill。',
      'error.network': '无法连接到 DeepSeek Harness。请确认它仍在运行后重试。',
      'error.unauthorized': '此页面已不再登录 Harness。请刷新页面后重试。',
      'error.invalidRequest': '请求无效。',
      'error.invalidName': '名称只能由小写单词组成，并用单个连字符连接。',
      'error.invalidDescription': '请填写描述。',
      'error.exists': '同名 Skill 已存在。',
      'error.invalidUrl': '请输入 http(s) 链接。',
      'error.fetchFailed': '下载失败。',
      'error.missingFrontmatter': '文件缺少 YAML frontmatter。',
      'error.missingName': 'frontmatter 缺少 name。',
      'error.missingDescription': 'frontmatter 缺少 description。',
      'error.notText': '文件不是文本。',
      'error.tooLarge': '文件过大。',
      'error.tooManyFiles': '选择的文件过多。',
      'error.fileTooLarge': '单个文件超过 2 MB 限制。',
      'error.importTooLarge': '所选内容超过 8 MB 导入限制。',
      'error.invalidPath': '文件路径未被接受。',
      'error.notFound': '这个 Skill 已不存在，请刷新列表。',
      'error.missing': 'Skill 文件缺失。',
      'error.notDeletable': '这个 Skill 不能删除。',
      'error.deleteFailed': '无法删除文件。',
      'error.writeFailed': '无法写入文件。',
      'error.generic': 'Harness 未能完成操作，请重试。',
      'error.genericWith': 'Harness 未能完成操作：{message}',
    }

    const ERROR_KEYS = {
      'forbidden': 'error.forbidden',
      'network': 'error.network',
      'unauthorized': 'error.unauthorized',
      'invalid-request': 'error.invalidRequest',
      'invalid-name': 'error.invalidName',
      'invalid-description': 'error.invalidDescription',
      'exists': 'error.exists',
      'invalid-url': 'error.invalidUrl',
      'fetch-failed': 'error.fetchFailed',
      'missing-frontmatter': 'error.missingFrontmatter',
      'missing-name': 'error.missingName',
      'missing-description': 'error.missingDescription',
      'not-text': 'error.notText',
      'too-large': 'error.tooLarge',
      'too-many-files': 'error.tooManyFiles',
      'file-too-large': 'error.fileTooLarge',
      'import-too-large': 'error.importTooLarge',
      'invalid-path': 'error.invalidPath',
      'not-found': 'error.notFound',
      'missing': 'error.missing',
      'not-deletable': 'error.notDeletable',
      'delete-failed': 'error.deleteFailed',
      'write-failed': 'error.writeFailed',
      'bundled': 'meta.readOnly.bundled',
      'runtime': 'meta.readOnly.runtime',
      'virtual': 'meta.readOnly.virtual',
    }

    const CSS = `
.skm-page { box-sizing: border-box; height: 100%; overflow: auto; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px; }
.skm-content { box-sizing: border-box; max-width: 980px; margin: 0 auto; padding: 24px 24px 64px; }
.skm-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.skm-title { margin: 0; font-size: 20px; line-height: 28px; font-weight: 600; }
.skm-subtitle { margin: 2px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.skm-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.skm-button { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 32px; padding: 0 12px; border: 0.5px solid transparent; border-radius: var(--dsw-radius-md, 8px); background: transparent; box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-border-l3, var(--dsw-alias-border-l2)); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 20px; white-space: nowrap; cursor: pointer; }
.skm-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.skm-button:active:not(:disabled) { background: var(--dsw-alias-interactive-bg-active); }
.skm-button:disabled { opacity: 0.4; cursor: not-allowed; }
.skm-button-primary { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); box-shadow: none; }
.skm-button-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
.skm-button-danger { color: var(--dsw-alias-state-error-primary); }
.skm-button-sm { height: 28px; padding: 0 10px; font-size: 12px; line-height: 18px; border-radius: var(--dsw-radius-sm, 6px); }
.skm-button:focus-visible, .skm-switch:focus-visible, .skm-input:focus-visible, .skm-text-input:focus-visible, .skm-textarea:focus-visible, .skm-link:focus-visible, .skm-tab:focus-visible, .skm-dialog-close:focus-visible, .skm-checkbox input:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.skm-sticky { position: sticky; top: 0; z-index: 5; margin-top: 12px; padding-top: 12px; background: var(--dsw-alias-bg-base); }
.skm-sticky > .skm-notice { margin: 0 0 8px; }
.skm-sticky > .skm-selection { margin-top: 0; }
.skm-notice { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-top: 16px; padding: 10px 12px; border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-1); box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-border-l1); font-size: 13px; line-height: 20px; overflow-wrap: anywhere; }
.skm-notice-success { color: var(--dsw-alias-state-success-primary); }
.skm-notice-warn { color: var(--dsw-alias-state-warn-primary); }
.skm-notice-error { color: var(--dsw-alias-state-error-primary); }
.skm-notice-info { color: var(--dsw-alias-label-secondary); }
.skm-warning { margin: 12px 0 0; color: var(--dsw-alias-state-warn-primary); font-size: 13px; line-height: 20px; }
.skm-error { margin: 0; color: var(--dsw-alias-state-error-primary); font-size: 13px; line-height: 20px; overflow-wrap: anywhere; }
.skm-toolbar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-top: 16px; }
.skm-search { display: inline-flex; align-items: center; gap: 6px; flex: 1 1 220px; min-width: 180px; height: 32px; padding: 0 10px; border: 0.5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2)); border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-tertiary); }
.skm-search:focus-within { border-color: var(--dsw-alias-state-business-primary); }
.skm-input { flex: 1; min-width: 0; border: none; outline: none; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; line-height: 22px; }
.skm-input::placeholder { color: var(--dsw-alias-label-tertiary); }
.skm-tabs { display: inline-flex; align-items: center; gap: 2px; padding: 2px; border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-1); box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-border-l1); }
.skm-tab { height: 26px; padding: 0 10px; border: 0; border-radius: var(--dsw-radius-sm, 6px); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; line-height: 18px; white-space: nowrap; cursor: pointer; }
.skm-tab:hover { background: var(--dsw-alias-interactive-bg-hover); }
.skm-tab[aria-pressed='true'] { background: var(--dsw-alias-interactive-bg-active, var(--dsw-alias-interactive-bg-hover)); color: var(--dsw-alias-label-primary); }
.skm-selection { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 12px; padding: 8px 12px; border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-1); box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-border-l1); }
.skm-selection-active { box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-brand-primary); }
.skm-selection-count { flex: 1 1 auto; min-width: 120px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
.skm-list { margin-top: 12px; border-radius: var(--dsw-radius-panel, 12px); background: var(--dsw-alias-bg-layer-1); box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-border-l1); overflow: hidden; }
.skm-rows { list-style: none; margin: 0; padding: 0; }
.skm-row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: flex-start; gap: 12px; padding: 12px 16px; }
.skm-row + .skm-row { border-top: 0.5px solid var(--dsw-alias-border-l1); }
.skm-row-selected { background: var(--dsw-alias-interactive-bg-hover); }
.skm-row > .skm-checkbox { margin-top: 3px; }
.skm-row-main { min-width: 0; }
.skm-row-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.skm-row-name { font-size: 14px; line-height: 22px; font-weight: 500; overflow-wrap: anywhere; }
.skm-row-scope { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
.skm-badge { display: inline-flex; align-items: center; height: 18px; padding: 0 6px; border-radius: var(--dsw-radius-xs, 4px); background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 18px; white-space: nowrap; }
.skm-badge-warn { color: var(--dsw-alias-state-warn-primary); }
.skm-badge-error { color: var(--dsw-alias-state-error-primary); }
.skm-row-description { margin: 4px 0 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; overflow-wrap: anywhere; }
.skm-row-description-expanded { display: block; -webkit-line-clamp: unset; }
.skm-row-meta { margin-top: 4px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
.skm-row-actions { display: flex; align-items: center; gap: 8px; }
.skm-link { margin-top: 2px; padding: 0; border: 0; background: transparent; color: var(--dsw-alias-brand-primary); font: inherit; font-size: 12px; line-height: 18px; cursor: pointer; }
.skm-empty { margin: 0; padding: 32px 16px; text-align: center; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; }
.skm-empty .skm-button { margin-top: 12px; }
.skm-checkbox { display: inline-flex; align-items: center; cursor: pointer; }
.skm-checkbox-control { position: relative; display: inline-flex; flex: none; }
.skm-checkbox input { appearance: none; box-sizing: border-box; flex: 0 0 auto; width: 16px; height: 16px; margin: 0; border: 0.5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2)); border-radius: var(--dsw-radius-xs, 4px); background: var(--dsw-alias-bg-layer-1); cursor: inherit; }
.skm-checkbox input:checked, .skm-checkbox input:indeterminate { border-color: var(--dsw-alias-button-primary-fill); background: var(--dsw-alias-button-primary-fill); }
.skm-checkbox input:disabled { cursor: default; opacity: 0.5; }
.skm-checkbox-mark { position: absolute; inset: 0; margin: auto; display: flex; width: 12px; height: 12px; visibility: hidden; pointer-events: none; color: var(--dsw-alias-label-primary-foreground); }
.skm-checkbox input:checked:not(:indeterminate) + .skm-checkbox-mark { visibility: visible; }
.skm-checkbox-dash { position: absolute; inset: 0; margin: auto; width: 8px; height: 2px; border-radius: 1px; visibility: hidden; pointer-events: none; background: var(--dsw-alias-label-primary-foreground); }
.skm-checkbox input:indeterminate ~ .skm-checkbox-dash { visibility: visible; }
.skm-switch { box-sizing: border-box; position: relative; flex: 0 0 auto; width: 36px; height: 20px; padding: 2px; border: 0; border-radius: 999px; background: var(--dsw-alias-border-l3, var(--dsw-alias-border-l2)); cursor: pointer; }
.skm-switch[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }
.skm-switch:disabled { cursor: default; opacity: 0.5; }
.skm-switch-thumb { display: block; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-label-primary-foreground); transition: transform 120ms ease; }
.skm-switch[aria-checked='false'] .skm-switch-thumb { background: var(--dsw-alias-switch-thumb, var(--dsw-alias-bg-layer-1)); }
.skm-switch[aria-checked='true'] .skm-switch-thumb { transform: translateX(16px); }
.skm-dialog { box-sizing: border-box; max-width: calc(100vw - 32px); max-height: calc(100dvh - 32px); margin: auto; padding: 0; border: 0; background: transparent; color: var(--dsw-alias-label-primary); pointer-events: auto; }
.skm-dialog::backdrop { background: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.32)); backdrop-filter: var(--dsw-mask-blur, blur(6px)); }
.skm-dialog-card { box-sizing: border-box; display: flex; flex-direction: column; width: min(420px, calc(100vw - 48px)); max-height: calc(100dvh - 48px); border-radius: var(--dsw-radius-panel, 16px); background: var(--dsw-alias-bg-layer-2); box-shadow: var(--dsw-elevation-prominent, 0 8px 32px rgba(0, 0, 0, 0.24)); }
.skm-dialog-wide { width: min(640px, calc(100vw - 48px)); }
.skm-dialog-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; padding: 20px 24px 12px; }
.skm-dialog-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; overflow-wrap: anywhere; }
.skm-dialog-close { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: var(--dsw-radius-sm, 6px); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.skm-dialog-close:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.skm-dialog-close:disabled { opacity: 0.4; cursor: not-allowed; }
.skm-dialog-body { display: flex; flex-direction: column; gap: 12px; min-width: 0; padding: 0 24px; overflow-y: auto; }
.skm-dialog-body > p { margin: 0; }
.skm-dialog-footer { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 20px 24px 24px; }
.skm-field { display: flex; flex-direction: column; gap: 4px; }
.skm-label { font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
.skm-hint { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.skm-text-input, .skm-textarea { box-sizing: border-box; width: 100%; padding: 6px 10px; border: 0.5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2)); border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; line-height: 22px; }
.skm-textarea { min-height: 120px; resize: vertical; font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 13px; line-height: 20px; }
.skm-detail-grid { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 4px 12px; margin: 0; font-size: 13px; line-height: 20px; }
.skm-detail-term { color: var(--dsw-alias-label-tertiary); }
.skm-detail-value { margin: 0; overflow-wrap: anywhere; }
.skm-pre { margin: 0; padding: 12px; max-height: 40vh; overflow: auto; border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-1); font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 12px; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere; }
.skm-candidates { list-style: none; display: flex; flex-direction: column; gap: 4px; margin: 0; padding: 0; max-height: 40vh; overflow: auto; }
.skm-candidate { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 10px; padding: 8px 10px; border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-1); }
.skm-candidate > .skm-checkbox { margin-top: 3px; }
.skm-candidate-name { font-size: 13px; line-height: 20px; font-weight: 500; overflow-wrap: anywhere; }
.skm-candidate-description { margin: 2px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.skm-candidate-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 4px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.skm-hidden { display: none; }
@media (max-width: 640px) {
  .skm-content { padding: 16px 12px 48px; }
  .skm-row { grid-template-columns: auto minmax(0, 1fr); }
  .skm-row-actions { grid-column: 2; }
}
`

    const GLYPHS = {
      check: ['M3.5 8.5l3 3 6-6.5'],
      close: ['M3.5 3.5l9 9M12.5 3.5l-9 9'],
      plus: ['M8 3v10M3 8h10'],
      trash: ['M2.5 4.2h11', 'M6 4.2V2.9c0-.4.3-.7.7-.7h2.6c.4 0 .7.3.7.7v1.3', 'M4 4.2l.6 8.3c0 .8.7 1.4 1.5 1.4h3.8c.8 0 1.5-.6 1.5-1.4l.6-8.3', 'M6.6 7v4.2M9.4 7v4.2'],
      refresh: ['M13 8a5 5 0 1 1-1.6-3.7', 'M13 2.5v2.6h-2.6'],
      search: ['M7.2 11.4a4.2 4.2 0 1 0 0-8.4 4.2 4.2 0 0 0 0 8.4z', 'M10.4 10.4l3 3'],
      upload: ['M8 10.5V3', 'M5 5.8L8 2.8l3 3', 'M3 12.5h10'],
      folder: ['M2 4.5c0-.6.4-1 1-1h3l1.5 1.5H13c.6 0 1 .4 1 1v6c0 .6-.4 1-1 1H3c-.6 0-1-.4-1-1v-6z'],
      file: ['M4 2.5h5l3 3v8H4v-11z', 'M9 2.5v3h3'],
      link: ['M6.8 9.2a2.5 2.5 0 0 0 3.5 0l2-2a2.5 2.5 0 0 0-3.5-3.5l-.7.7', 'M9.2 6.8a2.5 2.5 0 0 0-3.5 0l-2 2a2.5 2.5 0 0 0 3.5 3.5l.7-.7'],
      sparkle: ['M8 2.2l1.15 2.75c.17.4.5.73.9.9L12.8 7l-2.75 1.15c-.4.17-.73.5-.9.9L8 11.8 6.85 9.05a1.6 1.6 0 0 0-.9-.9L3.2 7l2.75-1.15c.4-.17.73-.5.9-.9L8 2.2z', 'M12.6 10.4v3', 'M11.1 11.9h3'],
    }

    function Glyph({ name, size = 14 }) {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: size,
        height: size,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      }, GLYPHS[name].map((d, index) => h('path', { key: index, d })))
    }

    /** The sidebar launcher glyph of the panel. */
    function PanelIcon({ size }) {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: size,
        height: size,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.3,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      }, GLYPHS.sparkle.map((d, index) => h('path', { key: index, d })))
    }

    function sourceGroup(row) {
      if (row.source === 'user-dsh' || row.source === 'user-agents') return 'user'
      if (row.source === 'project-dsh' || row.source === 'project-agents') return 'project'
      if (row.source === 'bundled') return 'bundled'
      return 'other'
    }

    function scopeLabels(scopes, t) {
      const names = []
      const sessions = scopes.filter(scope => scope.kind === 'session').length
      const presets = scopes.filter(scope => scope.kind === 'preset')
      if (scopes.some(scope => scope.kind === 'global')) names.push(t('scope.global'))
      if (presets.length <= 2) for (const scope of presets) names.push(t('scope.preset', { name: scope.label }))
      else names.push(t('scope.presets', { count: presets.length }))
      if (sessions === 1) names.push(t('scope.session'))
      else if (sessions > 1) names.push(t('scope.sessions', { count: sessions }))
      return names.join(t('separator.items'))
    }

    function errorText(result, t) {
      const key = ERROR_KEYS[result.code]
      if (key !== undefined) return t(key)
      return typeof result.message === 'string' && result.message !== '' && result.code !== 'http-error' && result.code !== 'internal'
        ? t('error.genericWith', { message: result.message })
        : t('error.generic')
    }

    function reasonList(failures, t) {
      return failures.map(item => `${item.name ?? item.key ?? ''}: ${errorText(item, t)}`).join(t('separator.reasons'))
    }

    const send = globalThis.__DSH_TRANSPORT__?.fetch ?? ((input, init) => globalThis.fetch(input, init))

    async function call(action, payload, signal) {
      let response
      try {
        response = await send(new URL(API_PATH, document.baseURI), {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ action, ...payload }),
          signal,
        })
      } catch (error) {
        if (signal?.aborted === true) return { ok: false, code: 'aborted' }
        return { ok: false, code: 'network', message: String(error?.message ?? error) }
      }
      let data = null
      try {
        data = await response.json()
      } catch {
        data = null
      }
      if (response.ok && data?.ok === true) return { ok: true, value: data }
      return {
        ok: false,
        code: typeof data?.code === 'string' ? data.code : response.status === 401 ? 'unauthorized' : 'http-error',
        message: typeof data?.message === 'string' ? data.message : `HTTP ${response.status}`,
      }
    }

    function toBase64(bytes) {
      let binary = ''
      const chunk = 0x8000
      for (let index = 0; index < bytes.length; index += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk))
      }
      return btoa(binary)
    }

    async function readPickedFiles(fileList) {
      const files = []
      const skipped = []
      let total = 0
      for (const file of Array.from(fileList)) {
        const relativePath = file.webkitRelativePath || file.name
        if (files.length >= MAX_UPLOAD_FILES) {
          skipped.push(relativePath)
          continue
        }
        if (file.size > MAX_UPLOAD_FILE_BYTES || total + file.size > MAX_UPLOAD_TOTAL_BYTES) {
          skipped.push(relativePath)
          continue
        }
        total += file.size
        const bytes = new Uint8Array(await file.arrayBuffer())
        files.push({ path: relativePath, base64: toBase64(bytes) })
      }
      return { files, skipped }
    }

    function Checkbox({ checked, indeterminate, disabled, label, onChange }) {
      const ref = useRef(null)
      useEffect(() => {
        if (ref.current !== null) ref.current.indeterminate = indeterminate === true
      }, [indeterminate])
      return h('label', { className: 'skm-checkbox' },
        h('span', { className: 'skm-checkbox-control' },
          h('input', { ref, type: 'checkbox', checked, disabled, 'aria-label': label, onChange }),
          h('span', { className: 'skm-checkbox-mark', 'aria-hidden': 'true' }, h(Glyph, { name: 'check', size: 12 })),
          h('span', { className: 'skm-checkbox-dash', 'aria-hidden': 'true' })))
    }

    function Switch({ checked, disabled, label, onClick }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': label,
        className: 'skm-switch',
        disabled,
        onClick,
      }, h('span', { className: 'skm-switch-thumb' }))
    }

    function Badge({ tone, children }) {
      return h('span', { className: tone === undefined || tone === null ? 'skm-badge' : `skm-badge skm-badge-${tone}` }, children)
    }

    function Dialog({ title, closeLabel, onClose, busy, wide, onSubmit, children, footer }) {
      const ref = useRef(null)
      const previousRef = useRef(null)
      useEffect(() => {
        const dialog = ref.current
        previousRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
        if (dialog !== null && !dialog.open) {
          try {
            dialog.showModal()
          } catch (error) {
            console.warn('skill-manager: showModal failed', error)
          }
        }
        dialog?.querySelector('[data-autofocus]')?.focus()
        return () => {
          const current = ref.current
          if (current !== null && current.open) {
            try {
              current.close()
            } catch {
              /* already detached */
            }
          }
          const previous = previousRef.current
          if (previous !== null && previous.isConnected) {
            try {
              previous.focus({ preventScroll: true })
            } catch {
              /* the trigger is gone */
            }
          }
        }
      }, [])
      const Card = onSubmit === undefined ? 'div' : 'form'
      return h('dialog', {
        ref,
        className: 'skm-dialog',
        'aria-label': title,
        onCancel: (event) => {
          event.preventDefault()
          if (busy !== true) onClose()
        },
        onClick: (event) => {
          const dialog = ref.current
          if (dialog === null || event.target !== dialog || busy === true) return
          const rect = dialog.getBoundingClientRect()
          const inside = event.clientX >= rect.left && event.clientX <= rect.right
            && event.clientY >= rect.top && event.clientY <= rect.bottom
          if (!inside) onClose()
        },
      },
      h(Card, { className: wide === true ? 'skm-dialog-card skm-dialog-wide' : 'skm-dialog-card', onSubmit },
        h('div', { className: 'skm-dialog-header' },
          h('h2', { className: 'skm-dialog-title' }, title),
          h('button', {
            type: 'button',
            className: 'skm-dialog-close',
            'aria-label': closeLabel,
            disabled: busy === true,
            onClick: onClose,
          }, h(Glyph, { name: 'close' }))),
        h('div', { className: 'skm-dialog-body' }, children),
        footer !== undefined && h('div', { className: 'skm-dialog-footer' }, footer)))
    }

    function SkillRow({ t, row, checked, expanded, busy, onToggle, onExpand, onSwitch, onDetail, onDelete }) {
      const long = row.description.length > LONG_DESCRIPTION
      const readOnly = row.readOnly === undefined ? undefined : t(`meta.readOnly.${row.readOnly}`)
      const workspaces = row.workspaces ?? []
      const scopes = row.scopes ?? []
      return h('li', { className: checked ? 'skm-row skm-row-selected' : 'skm-row' },
        h(Checkbox, {
          checked,
          label: t('row.select', { name: row.name }),
          onChange: (event) => { onToggle(row.id, event.nativeEvent.shiftKey === true) },
        }),
        h('div', { className: 'skm-row-main' },
          h('div', { className: 'skm-row-head' },
            h('span', { className: 'skm-row-name' }, row.name),
            h(Badge, null, t(`source.${sourceGroup(row)}`)),
            !row.enabled && h(Badge, { tone: 'warn' }, t('badge.disabled')),
            row.missing && h(Badge, { tone: 'error' }, t('badge.missing')),
            row.enabled && !row.modelInvocable && h(Badge, null, t('badge.userOnly')),
            workspaces.length > 0 && h('span', { className: 'skm-row-scope' },
              t('row.workspaces', { names: workspaces.map(item => item.title || item.path).join(t('separator.items')) }))),
          h('p', { className: expanded ? 'skm-row-description skm-row-description-expanded' : 'skm-row-description' }, row.description),
          long && h('button', { type: 'button', className: 'skm-link', onClick: onExpand }, t(expanded ? 'row.collapse' : 'row.expand')),
          h('div', { className: 'skm-row-meta' }, [row.path ?? t('meta.noFile'), readOnly].filter(Boolean).join(' · ')),
          scopes.length > 0 && h('div', { className: 'skm-row-meta' }, t('row.visibleIn', { names: scopeLabels(scopes, t) }))),
        h('div', { className: 'skm-row-actions' },
          h(Switch, {
            checked: row.enabled,
            disabled: busy || row.missing,
            label: t('row.toggle', { name: row.name }),
            onClick: () => { onSwitch([row.name], !row.enabled) },
          }),
          h('button', { type: 'button', className: 'skm-button skm-button-sm', disabled: busy, onClick: onDetail }, t('row.detail')),
          h('button', {
            type: 'button',
            className: 'skm-button skm-button-sm skm-button-danger',
            disabled: busy || !(row.deletable || row.missing),
            title: readOnly,
            'aria-label': readOnly === undefined ? t('row.deleteNamed', { name: row.name }) : `${t('row.deleteNamed', { name: row.name })}（${readOnly}）`,
            onClick: onDelete,
          }, h(Glyph, { name: 'trash', size: 12 }), t('row.delete'))))
    }

    function CreateDialog({ t, onClose, onCreated }) {
      const [name, setName] = useState('')
      const [description, setDescription] = useState('')
      const [whenToUse, setWhenToUse] = useState('')
      const [body, setBody] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const mountedRef = useRef(true)
      useEffect(() => {
        mountedRef.current = true
        return () => { mountedRef.current = false }
      }, [])
      const submit = async (event) => {
        event.preventDefault()
        if (busy) return
        setBusy(true)
        setError(null)
        const result = await call('create', { name: name.trim(), description, whenToUse, body })
        if (!mountedRef.current) return
        if (!result.ok) {
          setError(errorText(result, t))
          setBusy(false)
          return
        }
        onCreated(result.value)
      }
      return h(Dialog, {
        title: t('create.title'),
        closeLabel: t('action.close'),
        onClose,
        busy,
        wide: true,
        onSubmit: submit,
        footer: h(React.Fragment, null,
          h('button', { type: 'button', className: 'skm-button', disabled: busy, onClick: onClose }, t('action.cancel')),
          h('button', { type: 'submit', className: 'skm-button skm-button-primary', disabled: busy }, t(busy ? 'create.submitting' : 'create.submit'))),
      },
      h('div', { className: 'skm-field' },
        h('label', { className: 'skm-label', htmlFor: 'skm-create-name' }, t('create.name')),
        h('input', {
          id: 'skm-create-name',
          className: 'skm-text-input',
          value: name,
          autoComplete: 'off',
          spellCheck: false,
          'data-autofocus': true,
          onChange: (event) => { setName(event.target.value) },
        }),
        h('p', { className: 'skm-hint' }, t('create.nameHint'))),
      h('div', { className: 'skm-field' },
        h('label', { className: 'skm-label', htmlFor: 'skm-create-description' }, t('create.description')),
        h('textarea', {
          id: 'skm-create-description',
          className: 'skm-textarea',
          style: { minHeight: '72px' },
          value: description,
          onChange: (event) => { setDescription(event.target.value) },
        }),
        h('p', { className: 'skm-hint' }, t('create.descriptionHint'))),
      h('div', { className: 'skm-field' },
        h('label', { className: 'skm-label', htmlFor: 'skm-create-when' }, t('create.whenToUse')),
        h('input', {
          id: 'skm-create-when',
          className: 'skm-text-input',
          value: whenToUse,
          onChange: (event) => { setWhenToUse(event.target.value) },
        })),
      h('div', { className: 'skm-field' },
        h('label', { className: 'skm-label', htmlFor: 'skm-create-body' }, t('create.body')),
        h('textarea', {
          id: 'skm-create-body',
          className: 'skm-textarea',
          value: body,
          onChange: (event) => { setBody(event.target.value) },
        })),
      error !== null && h('p', { className: 'skm-error', role: 'alert' }, error))
    }

    function ImportDialog({ t, rows, onClose, onImported }) {
      const [tab, setTab] = useState('folder')
      const [files, setFiles] = useState([])
      const [candidates, setCandidates] = useState(null)
      const [ignoredCount, setIgnoredCount] = useState(0)
      const [oversizeCount, setOversizeCount] = useState(0)
      const [picked, setPicked] = useState(() => new Set())
      const [overwrite, setOverwrite] = useState(false)
      const [pasted, setPasted] = useState('')
      const [url, setUrl] = useState('')
      const [urlArmed, setUrlArmed] = useState(false)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const folderRef = useRef(null)
      const filesRef = useRef(null)
      const mountedRef = useRef(true)
      const runRef = useRef(0)
      const setFolderRef = useCallback((node) => {
        folderRef.current = node
        if (node !== null) {
          node.setAttribute('webkitdirectory', '')
          node.setAttribute('directory', '')
        }
      }, [])
      useEffect(() => {
        mountedRef.current = true
        return () => { mountedRef.current = false }
      }, [])

      const reset = () => {
        runRef.current += 1
        setBusy(false)
        setCandidates(null)
        setPicked(new Set())
        setIgnoredCount(0)
        setOversizeCount(0)
        setOverwrite(false)
        setUrlArmed(false)
        setError(null)
      }

      const inspect = async (upload) => {
        const token = runRef.current + 1
        runRef.current = token
        setBusy(true)
        setError(null)
        const result = await call('inspect', { files: upload.files })
        if (!mountedRef.current || token !== runRef.current) return
        setBusy(false)
        if (!result.ok) {
          setError(errorText(result, t))
          return
        }
        const skills = Array.isArray(result.value.skills) ? result.value.skills : []
        setFiles(upload.files)
        setCandidates(skills)
        setIgnoredCount(result.value.ignoredCount ?? 0)
        setOversizeCount(upload.skipped.length)
        setOverwrite(false)
        setPicked(new Set(skills.filter(skill => skill.error === undefined).map(skill => skill.key)))
      }

      const analyzePicked = async (fileList) => {
        const token = runRef.current + 1
        runRef.current = token
        setBusy(true)
        setError(null)
        const read = await readPickedFiles(fileList)
        if (!mountedRef.current || token !== runRef.current) return
        if (read.files.length === 0) {
          setBusy(false)
          setOversizeCount(read.skipped.length)
          setCandidates([])
          setError(t('import.noFiles'))
          return
        }
        await inspect(read)
      }

      const analyzeText = async () => {
        if (pasted.trim() === '') return
        const bytes = new TextEncoder().encode(pasted)
        await inspect({ files: [{ path: 'pasted/SKILL.md', base64: toBase64(bytes) }], skipped: [] })
      }

      const importSelected = async () => {
        const skills = [...picked].map(key => ({ key }))
        if (skills.length === 0 || busy) return
        setBusy(true)
        setError(null)
        const result = await call('import', { files, skills, overwrite })
        if (!mountedRef.current) return
        setBusy(false)
        if (!result.ok) {
          setError(errorText(result, t))
          return
        }
        const imported = result.value.imported ?? []
        const failed = result.value.failed ?? []
        onImported(imported, failed)
        if (failed.length === 0) {
          onClose()
          return
        }
        setPicked(new Set(failed.map(item => item.key)))
        setError(t('import.partial', { imported: imported.length, failed: failed.length, reasons: reasonList(failed, t) }))
      }

      const importUrl = async (event) => {
        event.preventDefault()
        if (busy || url.trim() === '') return
        if (overwrite && !urlArmed) {
          setUrlArmed(true)
          return
        }
        setBusy(true)
        setError(null)
        const result = await call('importUrl', { url: url.trim(), overwrite })
        if (!mountedRef.current) return
        setBusy(false)
        if (!result.ok) {
          setError(errorText(result, t))
          return
        }
        onImported([result.value], [])
        onClose()
      }

      const importable = (candidates ?? []).filter(skill => skill.error === undefined)
      const allPicked = importable.length > 0 && importable.every(skill => picked.has(skill.key))
      const conflicts = importable.filter(skill => picked.has(skill.key) && rows.some(row => row.name === skill.name)).length
      const toggle = (key) => {
        setPicked(previous => {
          const next = new Set(previous)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }
      const toggleAll = () => {
        setPicked(allPicked ? new Set() : new Set(importable.map(skill => skill.key)))
      }

      const tabs = h('div', { className: 'skm-tabs', role: 'group', 'aria-label': t('import.title') },
        ['folder', 'files', 'paste', 'url'].map(value => h('button', {
          key: value,
          type: 'button',
          className: 'skm-tab',
          'aria-pressed': tab === value ? 'true' : 'false',
          disabled: busy,
          onClick: () => { setTab(value); reset() },
        }, t(`import.tab.${value}`))))

      let body
      if (tab === 'folder' || tab === 'files') {
        body = h(React.Fragment, null,
          h('p', { className: 'skm-hint' }, t(tab === 'folder' ? 'import.folderHint' : 'import.filesHint')),
          h('input', {
            ref: setFolderRef,
            type: 'file',
            multiple: true,
            className: 'skm-hidden',
            tabIndex: -1,
            'aria-hidden': 'true',
            onChange: (event) => {
              const list = event.target.files
              if (list !== null && list.length > 0) void analyzePicked(list)
              event.target.value = ''
            },
          }),
          h('input', {
            ref: filesRef,
            type: 'file',
            multiple: true,
            accept: '.md,text/markdown',
            className: 'skm-hidden',
            tabIndex: -1,
            'aria-hidden': 'true',
            onChange: (event) => {
              const list = event.target.files
              if (list !== null && list.length > 0) void analyzePicked(list)
              event.target.value = ''
            },
          }),
          h('div', null,
            h('button', {
              type: 'button',
              className: 'skm-button',
              disabled: busy,
              'data-autofocus': true,
              onClick: () => { (tab === 'folder' ? folderRef : filesRef).current?.click() },
            }, h(Glyph, { name: tab === 'folder' ? 'folder' : 'file' }), t(tab === 'folder' ? 'import.chooseFolder' : 'import.chooseFiles'))))
      } else if (tab === 'paste') {
        body = h(React.Fragment, null,
          h('p', { className: 'skm-hint' }, t('import.pasteHint')),
          h('textarea', {
            className: 'skm-textarea',
            value: pasted,
            placeholder: t('import.pastePlaceholder'),
            'aria-label': t('import.pasteHint'),
            'data-autofocus': true,
            spellCheck: false,
            onChange: (event) => { setPasted(event.target.value) },
          }),
          h('div', null,
            h('button', { type: 'button', className: 'skm-button', disabled: busy || pasted.trim() === '', onClick: () => { void analyzeText() } },
              t(busy ? 'import.analyzing' : 'import.analyze'))))
      } else {
        body = h(React.Fragment, null,
          h('p', { className: 'skm-hint' }, t('import.urlHint')),
          h('input', {
            className: 'skm-text-input',
            type: 'url',
            value: url,
            placeholder: t('import.urlPlaceholder'),
            'aria-label': t('import.urlHint'),
            'data-autofocus': true,
            spellCheck: false,
            onChange: (event) => { setUrl(event.target.value); setUrlArmed(false) },
          }),
          h('div', null,
            h('button', { type: 'submit', className: 'skm-button skm-button-primary', disabled: busy || url.trim() === '' },
              t(busy ? 'import.submitting' : urlArmed ? 'import.urlConfirm' : 'import.urlSubmit'))),
          urlArmed && h('p', { className: 'skm-warning' }, t('import.overwriteWarning')))
      }

      const preview = candidates === null
        ? null
        : candidates.length === 0
          ? h('p', { className: 'skm-hint', role: 'status' }, t('import.none'))
          : h(React.Fragment, null,
            h('div', { className: 'skm-candidate-meta' },
              h(Checkbox, { checked: allPicked, indeterminate: picked.size > 0 && !allPicked, label: t('import.selectAll'), onChange: toggleAll }),
              h('span', null, t('import.found', { count: candidates.length }))),
            h('ul', { className: 'skm-candidates' },
              candidates.map(skill => {
                const exists = skill.name !== undefined && rows.some(row => row.name === skill.name)
                return h('li', { key: skill.key, className: 'skm-candidate' },
                  h(Checkbox, {
                    checked: picked.has(skill.key),
                    disabled: skill.error !== undefined,
                    label: skill.name ?? skill.key,
                    onChange: () => { toggle(skill.key) },
                  }),
                  h('div', null,
                    h('div', { className: 'skm-candidate-name' }, skill.name ?? skill.key),
                    skill.description !== undefined && h('p', { className: 'skm-candidate-description' }, skill.description),
                    h('div', { className: 'skm-candidate-meta' },
                      h('span', null, t('import.files', { count: skill.fileCount })),
                      exists && h(Badge, { tone: 'warn' }, t('import.conflict')),
                      skill.error !== undefined && h(Badge, { tone: 'error' }, t(ERROR_KEYS[skill.error] ?? 'error.generic')))))
              })),
            ignoredCount > 0 && h('p', { className: 'skm-hint' }, t('import.skipped', { count: ignoredCount })))

      const footer = h(React.Fragment, null,
        h('button', { type: 'button', className: 'skm-button', disabled: busy, onClick: onClose }, t('action.cancel')),
        tab !== 'url' && h('button', {
          type: 'button',
          className: 'skm-button skm-button-primary',
          disabled: busy || picked.size === 0 || (conflicts > 0 && !overwrite),
          onClick: () => { void importSelected() },
        }, t(busy ? 'import.submitting' : 'import.submit', { count: picked.size })))

      return h(Dialog, {
        title: t('import.title'),
        closeLabel: t('action.close'),
        onClose,
        busy,
        wide: true,
        onSubmit: tab === 'url' ? importUrl : undefined,
        footer,
      },
      tabs,
      body,
      oversizeCount > 0 && h('p', { className: 'skm-warning' }, t('import.oversize', { count: oversizeCount })),
      preview,
      (tab === 'url' || (candidates !== null && candidates.length > 0)) && h(Checkbox, {
        checked: overwrite,
        label: t('import.overwrite'),
        onChange: (event) => { setOverwrite(event.target.checked); setUrlArmed(false) },
      }),
      error !== null && h('p', { className: 'skm-error', role: 'alert' }, error))
    }

    function DetailDialog({ t, row, onClose }) {
      const [state, setState] = useState({ loading: true, content: null, path: row.path ?? null, truncated: false, error: null })
      const tRef = useRef(t)
      tRef.current = t
      useEffect(() => {
        let active = true
        const controller = new AbortController()
        void (async () => {
          const result = await call('read', { name: row.name }, controller.signal)
          if (!active) return
          if (result.ok) {
            setState({ loading: false, content: result.value.content, path: result.value.path, truncated: result.value.truncated === true, error: null })
          } else {
            setState({ loading: false, content: null, path: row.path ?? null, truncated: false, error: result.code === 'aborted' ? null : errorText(result, tRef.current) })
          }
        })()
        return () => {
          active = false
          controller.abort()
        }
      }, [row.name, row.path])
      return h(Dialog, {
        title: row.name,
        closeLabel: t('action.close'),
        onClose,
        wide: true,
        footer: h('button', { type: 'button', className: 'skm-button', 'data-autofocus': true, onClick: onClose }, t('action.close')),
      },
      h('dl', { className: 'skm-detail-grid' },
        h('dt', { className: 'skm-detail-term' }, t('detail.description')),
        h('dd', { className: 'skm-detail-value' }, row.description),
        row.whenToUse !== undefined && h('dt', { className: 'skm-detail-term' }, t('detail.whenToUse')),
        row.whenToUse !== undefined && h('dd', { className: 'skm-detail-value' }, row.whenToUse),
        h('dt', { className: 'skm-detail-term' }, t('detail.path')),
        h('dd', { className: 'skm-detail-value' }, state.path ?? t('meta.noFile')),
        h('dt', { className: 'skm-detail-term' }, t('detail.model')),
        h('dd', { className: 'skm-detail-value' }, t(row.modelInvocable ? 'detail.yes' : 'detail.no')),
        h('dt', { className: 'skm-detail-term' }, t('detail.user')),
        h('dd', { className: 'skm-detail-value' }, t(row.userInvocable ? 'detail.yes' : 'detail.no'))),
      h('div', { className: 'skm-field' },
        h('span', { className: 'skm-label' }, t('detail.content')),
        state.loading
          ? h('p', { className: 'skm-hint', role: 'status' }, t('detail.loading'))
          : state.error !== null
            ? h('p', { className: 'skm-error', role: 'alert' }, state.error)
            : state.content === null
              ? h('p', { className: 'skm-hint' }, t('detail.noContent'))
              : h('pre', { className: 'skm-pre' }, state.content),
        state.truncated && h('p', { className: 'skm-hint' }, t('detail.truncated'))))
    }

    function SkillManagerPage({ t }) {
      const [rows, setRows] = useState([])
      const [status, setStatus] = useState('loading')
      const [failure, setFailure] = useState(null)
      const [incomplete, setIncomplete] = useState(false)
      const [coverage, setCoverage] = useState(null)
      const [search, setSearch] = useState('')
      const [sourceFilter, setSourceFilter] = useState('all')
      const [stateFilter, setStateFilter] = useState('all')
      const [selected, setSelected] = useState(() => new Set())
      const [expanded, setExpanded] = useState(() => new Set())
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState(null)
      const [createOpen, setCreateOpen] = useState(false)
      const [importOpen, setImportOpen] = useState(false)
      const [detail, setDetail] = useState(null)
      const [confirm, setConfirm] = useState(null)
      const mountedRef = useRef(true)
      const controllerRef = useRef(null)
      const lastToggledRef = useRef(null)
      const rowsRef = useRef(rows)
      rowsRef.current = rows
      const tRef = useRef(t)
      tRef.current = t

      const load = useCallback(async () => {
        controllerRef.current?.abort()
        const controller = new AbortController()
        controllerRef.current = controller
        setStatus(current => current === 'ready' ? 'refreshing' : 'loading')
        const result = await call('list', {}, controller.signal)
        if (!mountedRef.current || controller.signal.aborted) return
        if (result.ok) {
          setRows(Array.isArray(result.value.skills) ? result.value.skills : [])
          setIncomplete(result.value.incomplete === true)
          setCoverage(result.value.coverage ?? null)
          setFailure(null)
          setStatus('ready')
          return
        }
        if (rowsRef.current.length > 0) {
          setNotice({ tone: 'error', text: errorText(result, tRef.current) })
          setStatus('ready')
          return
        }
        setFailure(result)
        setStatus('error')
      }, [])

      useEffect(() => {
        mountedRef.current = true
        void load()
        return () => {
          mountedRef.current = false
          controllerRef.current?.abort()
        }
      }, [load])

      useEffect(() => {
        setSelected(previous => {
          const next = new Set([...previous].filter(id => rows.some(row => row.id === id)))
          return next.size === previous.size ? previous : next
        })
      }, [rows])

      const visible = useMemo(() => {
        const query = search.trim().toLowerCase()
        return rows.filter(row => {
          if (sourceFilter !== 'all' && sourceGroup(row) !== sourceFilter) return false
          if (stateFilter === 'enabled' && !row.enabled) return false
          if (stateFilter === 'disabled' && row.enabled) return false
          if (query !== '' && !row.name.toLowerCase().includes(query) && !row.description.toLowerCase().includes(query)) return false
          return true
        })
      }, [rows, search, sourceFilter, stateFilter])
      const visibleIds = useMemo(() => visible.map(row => row.id), [visible])
      const selectedVisible = useMemo(() => visibleIds.filter(id => selected.has(id)).length, [visibleIds, selected])
      const allVisibleSelected = visibleIds.length > 0 && selectedVisible === visibleIds.length
      const someVisibleSelected = selectedVisible > 0 && !allVisibleSelected
      const enabledCount = useMemo(() => rows.filter(row => row.enabled).length, [rows])

      const run = useCallback(async (action, payload, describe) => {
        setBusy(true)
        setNotice(null)
        const result = await call(action, payload)
        if (!mountedRef.current) return
        if (!result.ok) {
          setNotice({ tone: 'error', text: errorText(result, t) })
          setBusy(false)
          return
        }
        describe(result.value)
        await load()
        if (mountedRef.current) setBusy(false)
      }, [load, t])

      const toggleRow = useCallback((id, shiftKey) => {
        setSelected(previous => {
          const next = new Set(previous)
          const last = lastToggledRef.current
          if (shiftKey && last !== null && last !== id) {
            const from = visibleIds.indexOf(last)
            const to = visibleIds.indexOf(id)
            if (from >= 0 && to >= 0) {
              for (const item of visibleIds.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(item)
              lastToggledRef.current = id
              return next
            }
          }
          if (next.has(id)) next.delete(id)
          else next.add(id)
          lastToggledRef.current = id
          return next
        })
      }, [visibleIds])

      const toggleAll = useCallback(() => {
        setSelected(previous => {
          const next = new Set(previous)
          if (allVisibleSelected) for (const id of visibleIds) next.delete(id)
          else for (const id of visibleIds) next.add(id)
          return next
        })
      }, [allVisibleSelected, visibleIds])

      const changeEnabled = useCallback((names, enabled) => {
        void run('setEnabled', { names, enabled }, (value) => {
          const changed = value.changed ?? []
          const failed = value.failed ?? []
          if (failed.length > 0) {
            setNotice({ tone: changed.length > 0 ? 'warn' : 'error', text: t('notice.partial', { count: failed.length, reasons: reasonList(failed, t) }) })
          } else if (changed.length === 0) {
            setNotice({ tone: 'info', text: t('notice.none') })
          } else {
            setNotice({ tone: 'success', text: t(enabled ? 'notice.enabled' : 'notice.disabled', { count: changed.length }) })
          }
        })
      }, [run, t])

      const askDelete = useCallback((ids) => {
        const chosen = rows.filter(row => ids.includes(row.id))
        setConfirm({
          deletable: chosen.filter(row => row.deletable || row.missing).map(row => row.id),
          skipped: chosen.filter(row => !(row.deletable || row.missing)).map(row => row.name),
        })
      }, [rows])

      const confirmDelete = useCallback(() => {
        const ids = confirm?.deletable ?? []
        setConfirm(null)
        void run('delete', { ids }, (value) => {
          const deleted = value.deleted ?? []
          const failed = value.failed ?? []
          if (failed.length > 0) {
            setNotice({ tone: deleted.length > 0 ? 'warn' : 'error', text: t('notice.partial', { count: failed.length, reasons: reasonList(failed, t) }) })
          } else {
            setNotice({ tone: 'success', text: t('notice.deleted', { count: deleted.length }) })
          }
        })
      }, [confirm, run, t])

      const selectedRows = rows.filter(row => selected.has(row.id))
      const selectedIds = selectedRows.map(row => row.id)
      const selectedNames = [...new Set(selectedRows.map(row => row.name))]
      const hiddenSelected = selected.size - selectedVisible
      const selectionText = selected.size === 0
        ? t('selection.none')
        : hiddenSelected > 0
          ? t('selection.countHidden', { count: selected.size, hidden: hiddenSelected })
          : t('selection.count', { count: selected.size })
      const tabs = (label, value, options, prefix, onChange) => h('div', { className: 'skm-tabs', role: 'group', 'aria-label': label },
        options.map(option => h('button', {
          key: option,
          type: 'button',
          className: 'skm-tab',
          'aria-pressed': value === option ? 'true' : 'false',
          onClick: () => { onChange(option) },
        }, t(`${prefix}.${option}`))))

      let list
      if (status === 'loading' && rows.length === 0) {
        list = h('p', { className: 'skm-empty', role: 'status' }, t('list.loading'))
      } else if (status === 'error') {
        list = h('div', { className: 'skm-empty', role: 'alert' },
          h('p', null, errorText(failure ?? { code: 'internal' }, t)),
          h('button', { type: 'button', className: 'skm-button', onClick: () => { void load() } }, t('action.retry')))
      } else if (visible.length === 0) {
        list = h('p', { className: 'skm-empty', role: 'status' }, t(rows.length === 0 ? 'list.empty' : 'list.noMatches'))
      } else {
        list = h('ul', { className: 'skm-rows', 'aria-busy': status === 'refreshing' ? 'true' : undefined },
          visible.map(row => h(SkillRow, {
            key: row.id,
            t,
            row,
            checked: selected.has(row.id),
            expanded: expanded.has(row.id),
            busy,
            onToggle: toggleRow,
            onExpand: () => {
              setExpanded(previous => {
                const next = new Set(previous)
                if (next.has(row.id)) next.delete(row.id)
                else next.add(row.id)
                return next
              })
            },
            onSwitch: changeEnabled,
            onDetail: () => { setDetail({ row }) },
            onDelete: () => { askDelete([row.id]) },
          })))
      }

      return h('section', { className: 'skm-page', 'aria-label': t('title') },
        h('style', null, CSS),
        h('div', { className: 'skm-content' },
          h('header', { className: 'skm-header' },
            h('div', null,
              h('h1', { className: 'skm-title' }, t('title')),
              h('p', { className: 'skm-subtitle' }, t('summary', { total: rows.length, enabled: enabledCount })),
              coverage !== null && h('p', { className: 'skm-subtitle' }, t('coverage', {
                presets: coverage.presets?.length ?? 0,
                workspaces: coverage.workspaces ?? 0,
                sessions: coverage.sessions ?? 0,
              }))),
            h('div', { className: 'skm-actions' },
              h('button', { type: 'button', className: 'skm-button skm-button-primary', disabled: busy, onClick: () => { setCreateOpen(true) } },
                h(Glyph, { name: 'plus' }), t('action.create')),
              h('button', { type: 'button', className: 'skm-button', disabled: busy, onClick: () => { setImportOpen(true) } },
                h(Glyph, { name: 'upload' }), t('action.import')),
              h('button', { type: 'button', className: 'skm-button', disabled: busy || status === 'loading', onClick: () => { void load() } },
                h(Glyph, { name: 'refresh' }), t('action.refresh')))),
          incomplete && h('p', { className: 'skm-warning', role: 'status' }, t('notice.incomplete')),
          h('div', { className: 'skm-toolbar' },
            h('div', { className: 'skm-search' },
              h(Glyph, { name: 'search' }),
              h('input', {
                type: 'search',
                className: 'skm-input',
                value: search,
                placeholder: t('search.placeholder'),
                'aria-label': t('search.label'),
                onChange: (event) => { setSearch(event.target.value) },
              })),
            tabs(t('filter.source'), sourceFilter, ['all', 'user', 'project', 'bundled', 'other'], 'source', setSourceFilter),
            tabs(t('filter.state'), stateFilter, ['all', 'enabled', 'disabled'], 'state', setStateFilter)),
          h('div', { className: 'skm-sticky' },
            notice !== null && h('div', { className: `skm-notice skm-notice-${notice.tone}`, role: 'status' },
              h('span', null, notice.text),
              h('button', { type: 'button', className: 'skm-dialog-close', 'aria-label': t('notice.dismiss'), onClick: () => { setNotice(null) } },
                h(Glyph, { name: 'close', size: 12 }))),
            h('div', { className: selected.size > 0 ? 'skm-selection skm-selection-active' : 'skm-selection' },
              h(Checkbox, {
                checked: allVisibleSelected,
                indeterminate: someVisibleSelected,
                disabled: visibleIds.length === 0,
                label: t('selection.all'),
                onChange: toggleAll,
              }),
              h('span', { className: 'skm-selection-count' }, selectionText),
              h('button', { type: 'button', className: 'skm-button skm-button-sm', disabled: busy || selected.size === 0, onClick: () => { changeEnabled(selectedNames, true) } }, t('selection.enable')),
              h('button', { type: 'button', className: 'skm-button skm-button-sm', disabled: busy || selected.size === 0, onClick: () => { changeEnabled(selectedNames, false) } }, t('selection.disable')),
              h('button', { type: 'button', className: 'skm-button skm-button-sm skm-button-danger', disabled: busy || selected.size === 0, onClick: () => { askDelete(selectedIds) } }, t('selection.delete')),
              h('button', { type: 'button', className: 'skm-button skm-button-sm', disabled: selected.size === 0, onClick: () => { setSelected(new Set()) } }, t('selection.clear')))),
          h('div', { className: 'skm-list' }, list)),
        createOpen && h(CreateDialog, {
          t,
          onClose: () => { setCreateOpen(false) },
          onCreated: (value) => {
            setCreateOpen(false)
            setNotice({ tone: 'success', text: t('notice.created', { name: value.name }) })
            void load()
          },
        }),
        importOpen && h(ImportDialog, {
          t,
          rows,
          onClose: () => { setImportOpen(false) },
          onImported: (imported, failed) => {
            setNotice(failed.length > 0
              ? { tone: 'warn', text: t('import.partial', { imported: imported.length, failed: failed.length, reasons: reasonList(failed, t) }) }
              : { tone: 'success', text: t('notice.imported', { count: imported.length }) })
            void load()
          },
        }),
        detail !== null && h(DetailDialog, { t, row: detail.row, onClose: () => { setDetail(null) } }),
        confirm !== null && h(Dialog, {
          title: t(confirm.deletable.length > 0 ? 'delete.title' : 'delete.titleNone', { count: confirm.deletable.length }),
          closeLabel: t('action.close'),
          onClose: () => { setConfirm(null) },
          busy,
          footer: h(React.Fragment, null,
            h('button', { type: 'button', className: 'skm-button', 'data-autofocus': true, onClick: () => { setConfirm(null) } }, t('action.cancel')),
            h('button', {
              type: 'button',
              className: 'skm-button skm-button-danger',
              disabled: busy || confirm.deletable.length === 0,
              onClick: confirmDelete,
            }, t(busy ? 'delete.deleting' : 'delete.confirm'))),
        },
        h('p', null, t('delete.description')),
        confirm.deletable.length > 0 && h('ul', { className: 'skm-candidates' },
          confirm.deletable.map(id => h('li', { key: id, className: 'skm-candidate-name' }, rows.find(row => row.id === id)?.name ?? id))),
        confirm.skipped.length > 0 && h('p', { className: 'skm-warning' }, t('delete.skipped', { names: confirm.skipped.join(t('separator.items')) }))))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'skill-manager: dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 30,
          locale: NS,
          label: () => t('panel'),
        }, PanelIcon))
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
        }, SkillManagerPage))
      },
    }
  },
})
