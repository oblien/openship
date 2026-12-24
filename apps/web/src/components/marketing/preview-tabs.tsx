import { Icon, type IconName } from "@repo/ui/icons";

type PreviewOption = {
  value: string;
  label: string;
  icon?: IconName;
  controls: string;
};

/** Native selection keeps the examples usable before hydration and without JavaScript. */
export function PreviewTabs({
  name,
  legend,
  options,
}: {
  name: string;
  legend: string;
  options: PreviewOption[];
}) {
  return (
    <fieldset className="preview-tabs">
      <legend className="sr-only">{legend}</legend>
      {options.map(({ value, label, icon, controls }, index) => (
        <label key={value}>
          <input
            className="sr-only"
            type="radio"
            name={name}
            value={value}
            defaultChecked={index === 0}
            aria-controls={controls}
          />
          {icon && <Icon name={icon} size={16} aria-hidden="true" />}
          {label}
        </label>
      ))}
    </fieldset>
  );
}
