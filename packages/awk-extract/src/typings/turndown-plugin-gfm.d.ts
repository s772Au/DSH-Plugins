/**
 * `turndown-plugin-gfm` 无官方类型声明，这里提供最小声明。
 * 上游 API: gfm / tables / strikethrough / taskListItems / highlightedCodeBlock
 * 均为 Turndown 插件函数 (service) => void。
 */

declare module 'turndown-plugin-gfm' {
  type Plugin = (service: unknown) => void;

  export const gfm: Plugin;
  export const tables: Plugin;
  export const strikethrough: Plugin;
  export const taskListItems: Plugin;
  export const highlightedCodeBlock: Plugin;

  const _default: {
    gfm: Plugin;
    tables: Plugin;
    strikethrough: Plugin;
    taskListItems: Plugin;
    highlightedCodeBlock: Plugin;
  };
  export default _default;
}
