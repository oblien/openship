"use client";

import { useState } from "react";
import styles from "./memory-budget.module.css";

const fields = [
  { label: "Running services", value: "2048" },
  { label: "System and reserve", value: "768" },
  { label: "Local builds", value: "1536" },
  { label: "Extra rollout memory", value: "640" },
];

const example = fields.map((field) => field.value);
const format = new Intl.NumberFormat("en-US");

export function MemoryBudget() {
  const [inputs, setInputs] = useState(example);
  const [overlap, setOverlap] = useState(false);
  const [running, reserve, build, rollout] = inputs.map(Number);
  const steady = running + reserve;
  const peak = steady + (overlap ? build + rollout : Math.max(build, rollout));
  const valid = inputs.every((value) => /^\d{1,9}$/.test(value)) && running > 0;

  return (
    <fieldset className={`not-prose ${styles.budget}`}>
      <legend className="sr-only">Deployment memory in MiB</legend>
      <div className={styles.fields}>
        {fields.map(({ label }, index) => (
          <label key={label}>
            {label}
            <span>
              <input
                inputMode="numeric"
                maxLength={9}
                value={inputs[index]}
                onChange={(event) =>
                  setInputs(inputs.map((value, i) => (index === i ? event.target.value : value)))
                }
              />
              MiB
            </span>
          </label>
        ))}
      </div>
      <label className={styles.check}>
        <input
          type="checkbox"
          checked={overlap}
          onChange={(event) => setOverlap(event.target.checked)}
        />
        Builds can run during rollout
      </label>
      <output aria-live="polite">
        {valid ? (
          <>
            <span>Estimated peak</span>
            <strong>{format.format(peak)} MiB</strong>
            <span className={styles.bar} aria-hidden="true">
              <span style={{ width: `${(steady / peak) * 100}%` }} />
            </span>
            {format.format(steady)} MiB with reserve + {format.format(peak - steady)} MiB for
            deployment
          </>
        ) : (
          "Use whole MiB values. Running services must use at least 1 MiB."
        )}
      </output>
      <button
        type="button"
        onClick={() => {
          setInputs(example);
          setOverlap(false);
        }}
      >
        Reset example
      </button>
    </fieldset>
  );
}
