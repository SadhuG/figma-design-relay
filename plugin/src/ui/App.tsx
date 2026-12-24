import { useState } from "react";
import { figmaTheme, themeRowText } from "../theme";
import { AppIcon, Chevron, CHIP_GLYPHS, Glyph, ThemeMark } from "./icons";
import type { PanelState } from "./panel-state";

const row = (label: string, value: string, attributes: { title?: string; className?: string }) => (
  <div className="row">
    <span className="row-label">{label}</span>
    <span className="row-value" {...attributes}>
      {value}
    </span>
  </div>
);

/** A dev build's switch for testing designs in either theme: on is dark. */
function ThemeRow({ panel }: { panel: PanelState }) {
  const figma = figmaTheme(document.documentElement.className);
  const dark = (panel.override ?? figma) === "dark";
  return (
    <div className="row theme">
      <span className="row-label">Theme</span>
      <button
        type="button"
        role="switch"
        aria-checked={dark}
        aria-label="Dark theme"
        className="theme-switch"
        onClick={() => panel.flipTheme(figma)}
      >
        <span className="theme-switch-knob">
          <ThemeMark dark={dark} />
        </span>
      </button>
      <span className="row-value theme-value">{themeRowText(figma, panel.override)}</span>
    </div>
  );
}

/** Goes to a layer by its id: selects it and zooms to it. A wrong id is a Figma notification. */
function JumpRow({ panel }: { panel: PanelState }) {
  const [nodeId, setNodeId] = useState("");
  return (
    <form
      className="row jump"
      onSubmit={(event) => {
        event.preventDefault();
        panel.jumpTo(nodeId);
      }}
    >
      <label className="row-label" htmlFor="jump-node-id">
        Go to layer
      </label>
      <input
        id="jump-node-id"
        className="jump-input"
        placeholder="Node ID, like 12:345"
        spellCheck={false}
        autoComplete="off"
        value={nodeId}
        onChange={(event) => setNodeId(event.target.value)}
      />
      <button type="submit" className="button">
        Go
      </button>
    </form>
  );
}

/** The whole panel, drawn from its state; `slot` is a dev build's name. */
export function App(props: { panel: PanelState; slot?: string; version: string }) {
  const { panel, slot, version } = props;
  const { chip, chipTitle, live, lost, sentNodes, diagramNodes, ...rows } = panel.view();
  const { collapsed } = panel;
  const toggle = collapsed ? "Expand" : "Collapse";

  const icon = <AppIcon dev={Boolean(slot)} live={live} size={collapsed ? 20 : 16} />;
  const glyph = CHIP_GLYPHS[chip.tone];
  const chipView = (
    <span className={`chip ${chip.tone}${glyph ? " has-icon" : ""}`} title={chipTitle}>
      {glyph && <Glyph art={glyph} size={collapsed ? 12 : 14} />}
      <span className="chip-text">{collapsed ? chip.short : chip.text}</span>
    </span>
  );
  const pill = slot && <span className="dev-pill">Dev: {slot}</span>;
  const button = (text: string, onClick: () => void, className = "button") => (
    <button type="button" className={className} onClick={onClick}>
      {text}
    </button>
  );

  return (
    <>
      <button
        type="button"
        className="toggle"
        onClick={() => panel.toggleCollapsed()}
        title={toggle}
        aria-label={toggle}
        aria-expanded={!collapsed}
      >
        <Chevron down={collapsed} />
      </button>

      {collapsed ? (
        <div className="bar">
          {icon}
          <span className="grow" />
          {pill}
          {chipView}
        </div>
      ) : (
        <div className="panel">
          <div className="rows">
            {row("File", rows.fileName, { title: rows.fileName })}
            {row("Selection", rows.selection, {})}
            {row("Relay", rows.relay, { className: "row-value mono" })}
            <JumpRow panel={panel} />
            {slot && <ThemeRow panel={panel} />}
          </div>
          <div className="footer">
            {icon}
            {chipView}
            <span className="grow" />
            {lost
              ? button("Retry now", () => panel.retryNow())
              : diagramNodes
                ? button("Select it", () => panel.showNodes(diagramNodes, true), "button diagram")
                : sentNodes
                  ? button("Show in canvas", () => panel.showNodes(sentNodes, false))
                  : (pill ?? <span className="version">v{version}</span>)}
          </div>
        </div>
      )}
    </>
  );
}
