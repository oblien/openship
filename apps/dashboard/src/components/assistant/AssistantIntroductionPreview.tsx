"use client";

import { useId, useState } from "react";
import { Icon, type IconName } from "@repo/ui/icons";
import { FeatureIllustration, type FeatureIllustrationName } from "@repo/ui/illustrations";
import { Tabs } from "@/components/ui/Tabs";
import { useI18n } from "@/components/i18n-provider";

/** These labelled examples are local presentation; they never run an agent or a task. */
export function AssistantIntroductionPreview() {
  const { t } = useI18n();
  const c = t.assistant.preview;
  const examples = {
    deploy: {
      label: c.deploy.label,
      illustration: "push-to-deploy",
      title: c.deploy.title,
      prompt: c.deploy.prompt,
      steps: [c.deploy.stepInspect, c.deploy.stepBuild, c.deploy.stepConnect],
      result: c.deploy.result,
      detail: c.deploy.detail,
      resultIcon: "check",
      caption: "",
    },
    investigate: {
      label: c.investigate.label,
      illustration: "logs-monitoring",
      title: c.investigate.title,
      prompt: c.investigate.prompt,
      steps: [c.investigate.stepLogs, c.investigate.stepTrace, c.investigate.stepFix],
      result: c.investigate.result,
      detail: c.investigate.detail,
      resultIcon: "git-branch",
      caption: "",
    },
    automate: {
      label: c.automate.label,
      illustration: "jobs-triggers",
      title: c.automate.title,
      prompt: c.automate.prompt,
      steps: [c.automate.stepTrigger, c.automate.stepCheck, c.automate.stepReport],
      result: c.automate.result,
      detail: c.automate.detail,
      resultIcon: "message",
      caption: c.automate.caption,
    },
  } satisfies Record<
    string,
    {
      label: string;
      illustration: FeatureIllustrationName;
      title: string;
      prompt: string;
      steps: string[];
      result: string;
      detail: string;
      resultIcon: IconName;
      caption: string;
    }
  >;

  type ExampleKey = keyof typeof examples;
  const exampleKeys = Object.keys(examples) as ExampleKey[];
  const exampleTabs = exampleKeys.map((key) => ({
    key,
    label: examples[key].label,
  }));
  const [selected, setSelected] = useState<ExampleKey>("deploy");
  const id = useId();

  return (
    <div className="@container min-w-0 rounded-2xl bg-card p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs font-medium text-muted-foreground">{c.explore}</p>
        <Tabs
          tabs={exampleTabs}
          value={selected}
          onChange={setSelected}
          idPrefix={id}
          ariaLabel={c.tabsLabel}
          variant="pills"
          size="sm"
          className="max-w-full"
        />
      </div>
      {exampleKeys.map((key) => {
        const example = examples[key];
        return (
          <section
            key={key}
            role="tabpanel"
            id={`${id}-panel-${key}`}
            aria-labelledby={`${id}-tab-${key}`}
            hidden={selected !== key}
            tabIndex={0}
            className="mt-6 rounded-xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
          >
            <div className="grid items-center gap-6 @[600px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
              <div>
                <FeatureIllustration
                  name={example.illustration}
                  className="illustration-color mb-4 h-16 w-20"
                />
                <h3 className="text-lg font-medium leading-7 text-foreground">{example.title}</h3>
                <p className="mt-2 max-w-md text-sm leading-6 text-muted-foreground">
                  &ldquo;{example.prompt}&rdquo;
                </p>
              </div>
              <div>
                <ol className="space-y-4" aria-label={c.actionsLabel}>
                  {example.steps.map((step, index) => (
                    <li
                      key={step}
                      className="relative flex items-start gap-3 text-sm leading-5 text-muted-foreground"
                    >
                      {index < example.steps.length - 1 && (
                        <span
                          aria-hidden="true"
                          className="absolute start-3 top-6 -bottom-4 border-s border-border/60"
                        />
                      )}
                      <span
                        aria-hidden="true"
                        className="relative flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-medium tabular-nums text-foreground"
                      >
                        {index + 1}
                      </span>
                      <span className="py-0.5">{step}</span>
                    </li>
                  ))}
                </ol>
                <div className="mt-5 flex items-start gap-3 rounded-xl bg-card p-4">
                  <Icon
                    name={example.resultIcon}
                    className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                  />
                  <div>
                    <p className="text-sm font-medium text-foreground">{example.result}</p>
                    <p className="mt-1 text-xs leading-5 text-muted-foreground">{example.detail}</p>
                  </div>
                </div>
              </div>
            </div>
            {example.caption && (
              <p className="mt-5 text-xs leading-5 text-muted-foreground">{example.caption}</p>
            )}
          </section>
        );
      })}
    </div>
  );
}
