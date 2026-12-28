// Positive and negative Semgrep rule fixtures for apps/desktop/src/**
import { createElement } from "react";

export function UnsafeView(html: string) {
  // ruleid: machina-no-dangerously-set-inner-html
  return <div dangerouslySetInnerHTML={{ __html: html }} />;
}

export function UnsafeCreateElement(html: string) {
  // ruleid: machina-no-dangerously-set-inner-html
  return createElement("div", { dangerouslySetInnerHTML: { __html: html } });
}

export function SafeView(text: string) {
  // ok: machina-no-dangerously-set-inner-html
  return <div>{text}</div>;
}

export function mutateDom(el: HTMLElement, content: string) {
  // ruleid: machina-no-dom-html-injection
  el.innerHTML = content;
  // ruleid: machina-no-dom-html-injection
  el.innerHTML += content;
  // ok: machina-no-dom-html-injection
  el.textContent = content;
}

export function runDynamic(code: string) {
  // ruleid: machina-no-dynamic-code-execution
  eval(code);
  // ok: machina-no-dynamic-code-execution
  return JSON.parse(code);
}

export function readEnv() {
  // ruleid: machina-no-client-secret-env
  const bad = process.env.GITHUB_TOKEN;
  // ok: machina-no-client-secret-env
  const good = import.meta.env.MODE;
  return { bad, good };
}
