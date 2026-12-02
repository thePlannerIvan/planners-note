import { HighlightStyle, LanguageDescription, StreamLanguage } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { javascript } from '@codemirror/lang-javascript';
import { python } from '@codemirror/lang-python';
import { json } from '@codemirror/lang-json';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { yaml } from '@codemirror/lang-yaml';
import { sql } from '@codemirror/lang-sql';
import { shell } from '@codemirror/legacy-modes/mode/shell';

export const CORE_LANGUAGES = [
  LanguageDescription.of({
    name: 'JavaScript',
    alias: ['js', 'jsx', 'mjs', 'cjs', 'node'],
    support: javascript({ jsx: true }),
  }),
  LanguageDescription.of({
    name: 'TypeScript',
    alias: ['ts', 'tsx'],
    support: javascript({ jsx: true, typescript: true }),
  }),
  LanguageDescription.of({
    name: 'Python',
    alias: ['py', 'python3'],
    support: python(),
  }),
  LanguageDescription.of({
    name: 'JSON',
    alias: ['json', 'jsonc', 'jsonl'],
    support: json(),
  }),
  LanguageDescription.of({
    name: 'CSS',
    alias: ['css', 'scss'],
    support: css(),
  }),
  LanguageDescription.of({
    name: 'HTML',
    alias: ['html', 'htm', 'xml', 'svg'],
    support: html(),
  }),
  LanguageDescription.of({
    name: 'YAML',
    alias: ['yaml', 'yml'],
    support: yaml(),
  }),
  LanguageDescription.of({
    name: 'SQL',
    alias: ['sql', 'sqlite', 'postgres', 'mysql'],
    support: sql(),
  }),
  LanguageDescription.of({
    name: 'Shell',
    alias: ['sh', 'bash', 'zsh', 'shell'],
    support: StreamLanguage.define(shell),
  }),
];

/**
 * Bear-tuned syntax highlighting using CSS custom properties so light & dark themes stay consistent.
 */
export const bearHighlightStyle = HighlightStyle.define([
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'var(--syn-comment, #6e7781)', fontStyle: 'italic' },
  { tag: [tags.keyword, tags.controlKeyword, tags.operatorKeyword, tags.definitionKeyword, tags.moduleKeyword], color: 'var(--syn-keyword, #cf222e)', fontWeight: '500' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: 'var(--syn-string, #0a3069)' },
  { tag: [tags.number, tags.integer, tags.float, tags.bool, tags.null, tags.atom], color: 'var(--syn-number, #0550ae)' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: 'var(--syn-function, #8250df)' },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.macroName], color: 'var(--syn-type, #953800)' },
  { tag: [tags.propertyName, tags.attributeName], color: 'var(--syn-prop, #116329)' },
  { tag: [tags.tagName], color: 'var(--syn-tag, #116329)' },
  { tag: [tags.operator, tags.punctuation], color: 'var(--syn-op, #57606a)' },
  { tag: [tags.meta, tags.processingInstruction], color: 'var(--syn-meta, #6e7781)' },
]);
