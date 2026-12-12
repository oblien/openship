"use client";

import { projectEnvironmentHref } from "@/context/project-environments";
import { Tabs } from "@/components/ui/Tabs";
import { useProjectSettings } from "@/context/ProjectSettingsContext";

/** Group existing project screens without duplicating their content or routes. */
export function ProjectTabSections() {
  const { id, tabs, activeTab, activeTabGroup, setActiveTab } = useProjectSettings();
  const group = tabs.find((tab) => tab.id === activeTabGroup);

  if (!group?.sections || group.sections.length < 2) return null;

  return (
    <nav aria-label={group.label}>
      <Tabs
        tabs={group.sections.map((section) => ({
          key: section.id,
          label: section.label,
          href: projectEnvironmentHref(id, section.id),
        }))}
        value={activeTab}
        onChange={setActiveTab}
      />
    </nav>
  );
}
