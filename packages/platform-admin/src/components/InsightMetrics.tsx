/** 原列表摘要的紧凑事实行，公共设置与业务页面共用同一呈现。 */
import { useId, useState, type ReactNode } from "react";
import { ChartNoAxesCombined, ChevronDown, ChevronUp } from "lucide-react";
import { useLocale } from "../app/locale";
import { Button } from "./ui/Button";
import { AnimatedNumber } from "./ui/AnimatedNumber";
import { useNarrowListScreen } from "./ui/data-table/useCompactList";
import styles from "./InsightMetrics.module.css";

export function InsightMetrics({ items }: { items: { label: string; value?: number; suffix?: string }[] }) {
  return <dl className={styles.metrics}>{items.map(item => <div key={item.label}><dt>{item.label}</dt><dd>{item.value === undefined ? "—" : <AnimatedNumber value={item.value} suffix={item.suffix} />}</dd></div>)}</dl>;
}

/** 只展开当前页签的统计。汇总范围和筛选仍由原业务查询决定。 */
export function ListOverview({ view, children, summary }: { view: ReactNode; children: ReactNode; summary?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const narrow = useNarrowListScreen();
  const { locale } = useLocale();
  const label = locale === "en-US" ? "Overview" : "数据概览";
  return <>
    <div className={styles.heading}>
      {view}
      <Button type="text" aria-expanded={open} aria-controls={id} aria-label={label} onClick={() => setOpen(!open)}
        icon={<ChartNoAxesCombined size={16} aria-hidden />}>
        {!narrow && label}{open ? <ChevronUp size={14} aria-hidden /> : <ChevronDown size={14} aria-hidden />}
      </Button>
    </div>
    <div className={styles.overview} id={id} role="group" aria-label={label} hidden={!open}>
      {open && <>{children}{summary}</>}
    </div>
  </>;
}

export function OverviewFilter({ children, count, selected, onClick }: {
  children: ReactNode; count?: number; selected: boolean; onClick: () => void;
}) {
  return <Button type="text" aria-pressed={selected} onClick={onClick}>
    {children}<span className={styles.count}>{count ?? "—"}</span>
  </Button>;
}
