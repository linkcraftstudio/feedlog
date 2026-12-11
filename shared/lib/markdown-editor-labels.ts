import { normalizeLocale, type LocaleCode } from '../constants/locales'

export const toolbarFormats: Record<string, string> = {
  bold: 'bold', italic: 'italic', strikeThrough: 'strike', codeRow: 'code', title: 'heading', link: 'link',
  quote: 'blockquote', unorderedList: 'bulletList', orderedList: 'orderedList', task: 'taskList', code: 'codeBlock',
}
export const toolbarLabels = {
  en: { bold: 'bold', italic: 'italic', strikeThrough: 'strikethrough', title: 'heading', quote: 'blockquote', unorderedList: 'unordered list', orderedList: 'ordered list', task: 'task list', code: 'block-level code', codeRow: 'inline code', link: 'link', image: 'image', table: 'table', revoke: 'undo', next: 'redo', previewOnly: 'preview only', preview: 'preview', save: 'save', fullscreen: 'fullscreen', pageFullscreen: 'page fullscreen', upload: 'Upload Images', crop: 'Crop And Upload', url: 'Image link', address: 'Enter a link...', description: 'Description', addressLabel: 'URL', paragraph: 'Paragraph', editLink: 'Edit link', unlink: 'Remove link', openLink: 'Open link', linkActions: 'Link actions', ok: 'OK', cancel: 'Cancel', count: 'characters' },
  zh: { bold: '加粗', italic: '斜体', strikeThrough: '删除线', title: '标题', quote: '引用', unorderedList: '无序列表', orderedList: '有序列表', task: '任务列表', code: '代码块', codeRow: '行内代码', link: '链接', image: '图片', table: '表格', revoke: '撤销', next: '重做', previewOnly: '预览', preview: '预览', save: '保存', fullscreen: '全屏', pageFullscreen: '页面全屏', upload: '上传图片', crop: '裁剪并上传', url: '图片链接', address: '请输入链接...', description: '描述', addressLabel: '地址', paragraph: '正文', editLink: '编辑链接', unlink: '取消链接', openLink: '打开链接', linkActions: '链接操作', ok: '确定', cancel: '取消', count: '字符' },
}

export function resolveEditorLocale(language?: string): LocaleCode | undefined {
  return normalizeLocale(language) ?? undefined
}

export function buildToolbarLabels(
  localize: (key: string) => string,
  fallbackLocale?: LocaleCode,
): typeof toolbarLabels.en {
  const base = toolbarLabels[fallbackLocale === 'zh' || fallbackLocale === 'zh-TW' ? 'zh' : 'en']
  const preview = localize('previewOnly')
  return {
    ...base,
    bold: localize('bold'),
    italic: localize('italic'),
    strikeThrough: localize('strikeThrough'),
    title: localize('title'),
    quote: localize('quote'),
    unorderedList: localize('unorderedList'),
    orderedList: localize('orderedList'),
    task: localize('task'),
    code: localize('code'),
    codeRow: localize('codeRow'),
    link: localize('link'),
    image: localize('image'),
    table: localize('table'),
    revoke: localize('revoke'),
    next: localize('next'),
    previewOnly: preview,
    preview,
    save: localize('save'),
    fullscreen: localize('fullscreen'),
    pageFullscreen: localize('pageFullscreen'),
    upload: localize('upload'),
    crop: localize('cropAndUpload'),
    url: localize('imageLink'),
    address: localize('enterLink'),
    description: localize('text'),
    addressLabel: localize('url'),
    paragraph: localize('paragraph'),
    editLink: localize('editLink'),
    unlink: localize('unlink'),
    openLink: localize('openLink'),
    linkActions: localize('linkActions'),
    ok: localize('confirm'),
    cancel: localize('cancel'),
    count: localize('characterCount'),
  }
}
