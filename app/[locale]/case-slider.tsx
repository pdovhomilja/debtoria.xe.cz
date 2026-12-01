"use client";

import { useState, type CSSProperties } from "react";

export type CaseSliderCopy = {
  slider: string;
  hint: string;
  sections: { manage: string; collect: string; sell: string };
  stages: { name: string; clause: string; body: string }[];
  card: Record<string, string>;
  reference: string;
  invoices: { label: string; due: string; amount: string }[];
  total: string;
};

// Which panel section the case card sits in at each stage (invoices, attorney, collect, sell).
const SECTION_OF_STAGE = ["manage", "manage", "collect", "sell"] as const;

// One sample case moved through the stages with a range slider; the card fragment on the right
// shows the state of that stage in the product's own vocabulary.
export function CaseSlider({ copy, heading, headingId }: { copy: CaseSliderCopy; heading: string; headingId: string }) {
  const [stage, setStage] = useState(0);
  const c = copy.card;
  const current = copy.stages[stage];
  const section = SECTION_OF_STAGE[stage];

  const rows: [string, string][][] = [
    [
      ...copy.invoices.map((i): [string, string] => [`${i.label} · ${i.due}`, i.amount]),
      [c.principal, copy.total],
      [c.interest, c.interestValue],
      [c.step, c.stepValue],
    ],
    [
      [c.docStatement, c.stGenerated],
      [c.docReminder, c.stSent],
      [c.docPresuit, c.stIssued],
      [c.docLawsuit, c.stWithAttorney],
      [c.order, c.orderValue],
    ],
    [
      [c.channel, c.channelValue],
      [c.deal, c.dealValue],
      [c.approvedYou, c.yes],
      [c.approvedThem, c.yes],
      [c.state, c.agreed],
      [c.payee, c.payeeValue],
    ],
    [
      [c.offer, c.offerValue],
      [c.buyer, c.buyerValue],
      [c.accessSummary, c.accessSummaryValue],
      [c.accessSheet, c.accessSheetValue],
      [c.accessDocs, c.accessDocsValue],
      [c.owner, c.ownerValue],
    ],
  ];

  return (
    <div className="lp-flow-grid" style={{ "--stage": stage } as CSSProperties}>
      <h2 id={headingId} className="lp-flow-heading">
        {heading}
      </h2>
      <div className="lp-flow-text">
        <div key={stage} className="lp-flow-swap" aria-live="polite">
          <h3 className="lp-flow-clause">{current.clause}</h3>
          <p className="lp-flow-body">{current.body}</p>
        </div>
      </div>

      <div className="lp-flow-card-field">
        <article className="lp-card" data-ui aria-label={`${c.sample} ${copy.reference}`}>
          <header className="lp-card-head">
            <span className="lp-card-sample">{c.sample}</span>
            <span className="lp-card-ref">{copy.reference}</span>
            <span className="lp-card-debtor">
              {c.debtor}: {c.debtorName}
            </span>
          </header>
          <ul className="lp-card-tabs" aria-label={copy.slider}>
            {(["manage", "collect", "sell"] as const).map((s) => (
              <li key={s} className={s === section ? "is-active" : undefined} aria-current={s === section ? "step" : undefined}>
                <span aria-hidden className="lp-card-dot" />
                {copy.sections[s]}
              </li>
            ))}
          </ul>
          <dl key={stage} className="lp-card-rows lp-flow-swap">
            {rows[stage].map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        </article>
      </div>

      <div className="lp-flow-control">
        <div className="lp-range-wrap">
          <div className="lp-range-track" aria-hidden>
            <span />
          </div>
          <input
            type="range"
            min={0}
            max={copy.stages.length - 1}
            step={1}
            value={stage}
            onChange={(e) => setStage(Number(e.target.value))}
            aria-label={copy.slider}
            aria-valuetext={current.name}
            aria-describedby="lp-flow-hint"
            className="lp-range"
          />
        </div>
        <ol className="lp-flow-names">
          {copy.stages.map((s, i) => (
            <li key={s.name}>
              <button type="button" onClick={() => setStage(i)} aria-pressed={i === stage}>
                {s.name}
              </button>
            </li>
          ))}
        </ol>
        <p id="lp-flow-hint" className="lp-flow-hint">
          {copy.hint}
        </p>
      </div>
    </div>
  );
}
