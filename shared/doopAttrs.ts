/**
 * Every `data-doop-*` attribute Doop writes or reads, in one place. Most of them sit in a frame's
 * stored HTML: a persisted contract that comments, element links, components, prototypes, locks and
 * drawings hang on, and that agents are told to keep when they rewrite markup. A misspelt copy
 * matches nothing and fails silently, so code names an attribute through `DOOP_ATTR`, never as a
 * string. Each key is the attribute's name after `data-doop-`, in camelCase.
 *
 * Spelled out on purpose elsewhere: tests (they check the stored format on their own), prose for
 * agents and people (tool descriptions, guides, error messages), `public/doop-sync.js` (shipped
 * unbundled) and functions serialized into a browser page (`page.evaluate`), which cannot import.
 */
export const DOOP_ATTR = {
  /* --- elements and layers --- */
  /** an element's stable id (6 lowercase letters or digits): what comments and element links point at */
  id: 'data-doop-id',
  /** a layer's name as the Layers panel shows it */
  name: 'data-doop-name',
  /** a locked layer: the stage will not hover, pick or edit it or anything inside it */
  locked: 'data-doop-locked',
  /** a layer hidden with the Layers panel's eye, switched off with an inline display */
  hidden: 'data-doop-hidden',
  /** the inline display a hidden layer had (with ` !important` when it had it), put back on show */
  display: 'data-doop-display',

  /* --- drawing and text --- */
  /** a drawn layer and its kind: `group`, `path`, `text`, `image`, `svg` or a shape tool's name */
  drawing: 'data-doop-drawing',
  /** on `<body>`: a standalone element, a drawing on the canvas with no frame around it */
  canvasElement: 'data-doop-canvas-element',
  /** a paragraph edited as one text layer */
  text: 'data-doop-text',
  /** a styled run being inserted while a text edit restyles a selection; never saved */
  run: 'data-doop-run',
  /** the hidden `<svg>` that holds an imported file's gradients, clips and masks: no layer of its own */
  defs: 'data-doop-defs',

  /* --- components (.context/reference/component-model.md) --- */
  /** a component's main */
  component: 'data-doop-component',
  /** an instance's root, naming its component */
  instance: 'data-doop-instance',
  /** on an instance: the component revision its markup was last rendered from */
  rev: 'data-doop-rev',
  /** on an instance: its prop values, as JSON */
  props: 'data-doop-props',
  /** On a nested override, the names in props that still follow the parent. */
  inherited: 'data-doop-inherited',
  /** on an instance: its per-part overrides, as JSON */
  overrides: 'data-doop-overrides',
  /** a template element's stable key: what an override is pinned to */
  part: 'data-doop-part',
  /** a template element whose children each instance supplies */
  slot: 'data-doop-slot',
  /** on a `<template slot>` of a stored reference: the part key of the slot it fills, which stays
   *  the slot's when it is renamed */
  slotKey: 'data-doop-slot-key',
  /** on a slot: the components suggested for it, comma-separated */
  slotSuggest: 'data-doop-slot-suggest',
  /** `label` binds the text; `href:link,--accent:accent,style.color:ink` bind attributes and styles */
  prop: 'data-doop-prop',
  /** `showIcon`, `!showIcon`, `tone=ghost` or `tone!=ghost`: the element exists only when this holds */
  if: 'data-doop-if',
  /** a `<doop-use>` that could not be rendered when its frame was read, kept whole (base64url source) */
  lostUse: 'data-doop-lost-use',
  /** a component's scoped CSS in the head of a frame that uses it */
  componentCss: 'data-doop-component-css',
  /** a stylesheet link or framework script a component brought into a frame's head */
  componentHead: 'data-doop-component-head',
  /** the stylesheet update_component writes in the frame holding the main */
  componentSource: 'data-doop-component-source',
  /** a detached instance's root: `<component id>.<rev>`, what its frozen stylesheet is scoped to */
  detachedFrom: 'data-doop-detached-from',
  /** that frozen stylesheet, in the head of the frame holding the detached element */
  detachedCss: 'data-doop-detached-css',

  /* --- tokens, themes and fonts --- */
  /** the `<style>` block of the canvas's design tokens, composed in when a frame is read */
  tokens: 'data-doop-tokens',
  /** switches a frame or a subtree to a token theme: `<html data-doop-theme="dark">` */
  theme: 'data-doop-theme',
  /** the `<style>` block of `@font-face` rules for the custom fonts a frame uses */
  fonts: 'data-doop-fonts',
  /** the `<link>` to the hosted web fonts a frame uses */
  webfonts: 'data-doop-webfonts',
  /** the `<style>` block of fonts a PDF import embedded */
  pdfFonts: 'data-doop-pdf-fonts',

  /* --- prototypes (shared/prototype.ts) --- */
  /** an interaction's trigger: `click`, `hover`, `press`, `key:Escape` … */
  on: 'data-doop-on',
  /** an interaction's action: `navigate:<frameId>`, `back`, `overlay:<frameId>` … */
  action: 'data-doop-action',
  /** how a navigation animates: `dissolve`, `slide-left` … */
  transition: 'data-doop-transition',
  /** a transition's length in milliseconds */
  duration: 'data-doop-duration',
  /** where an overlay opens: `center`, `anchor` … */
  overlayPosition: 'data-doop-overlay-position',
  /** an anchored overlay's offset from its anchor, `x,y` */
  overlayOffset: 'data-doop-overlay-offset',
  /** whether a click outside an overlay closes it */
  overlayCloseOutside: 'data-doop-overlay-close-outside',
  /** whether an overlay dims what is behind it */
  overlayBackdrop: 'data-doop-overlay-backdrop',
  /** several interactions on one element, as a JSON array of `{ on, action, … }` */
  interactions: 'data-doop-interactions',

  /* --- the editor's own markup, outside stored frame HTML --- */
  /** the `<iframe>` a canvas frame renders in */
  frame: 'data-doop-frame',
  /** the `<iframe>` a prototype player screen renders in */
  protoFrame: 'data-doop-proto-frame',
  /** the session replay recorder's `<script>` inside a frame */
  replay: 'data-doop-replay',
  /** the park, where far frames' iframes wait out of sight (`useParkedFrames`); session replay records nothing in it */
  park: 'data-doop-park',
  /** the `<style>` of rules a layer pasted into another frame carried with it */
  carried: 'data-doop-carried',
  /** the scope a carried layer's rules are cut to */
  carriedScope: 'data-doop-carried-scope',
  /** the height release a render installs to measure a frame's content (`server/render/screenshot.ts`) */
  fit: 'data-doop-fit',
  /** the `<style>` a website import's collected CSS rides in */
  import: 'data-doop-import',

  /* --- the embeddable sync snippet (public/doop-sync.js) --- */
  /** a subtree the snippet redacts before it uploads */
  mask: 'data-doop-mask',
  /** an element the snippet never uploads */
  syncIgnore: 'data-doop-sync-ignore',
  /** the `<style>` the snippet's collected CSS rides in */
  sync: 'data-doop-sync',
} as const

/** What every Doop attribute starts with: a prop may not take a name that would read as one. */
export const DOOP_ATTR_PREFIX = 'data-doop-'

/** Persisted import identity. Community copies strip it even without the original importer. */
export const FIGMA_COMPONENT_ATTR = 'data-figma-component'
