import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CalendarDays, Check, ChevronDown, ChevronLeft, ChevronRight, Clock3, X } from "lucide-react";

export interface GlassSelectOption {
  value: string;
  label: string;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatDateKey(year: number, month: number, day: number): string {
  return `${year}-${pad2(month + 1)}-${pad2(day)}`;
}

function parseLocalDateTime(value: string): {
  year: number;
  month: number;
  day: number;
  hour24: number;
  minute: number;
} | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const hour24 = Number(match[4]);
  const minute = Number(match[5]);
  if (month < 0 || month > 11 || day < 1 || day > 31 || hour24 > 23 || minute > 59) return null;
  return { year, month, day, hour24, minute };
}

function computePopoverPosition(
  anchor: DOMRect,
  desiredWidth: number,
  estimatedHeight: number,
): { top: number; left: number; width: number; maxHeight: number } {
  const margin = 12;
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const width = Math.min(desiredWidth, viewportWidth - margin * 2);
  let left = anchor.left;
  if (left + width > viewportWidth - margin) {
    left = Math.max(margin, viewportWidth - margin - width);
  }
  const spaceBelow = viewportHeight - anchor.bottom - margin;
  const spaceAbove = anchor.top - margin;
  const openAbove = spaceBelow < Math.min(estimatedHeight, 260) && spaceAbove > spaceBelow;
  const maxHeight = Math.max(180, openAbove ? spaceAbove - 6 : spaceBelow - 6);
  const actualHeight = Math.min(estimatedHeight, maxHeight);
  const top = openAbove
    ? Math.max(margin, anchor.top - actualHeight - 6)
    : Math.min(viewportHeight - margin - actualHeight, anchor.bottom + 6);
  return { top, left, width, maxHeight };
}

export function GlassSelect({
  value,
  options,
  onChange,
  disabled = false,
  placeholder = "Select…",
  ariaLabel,
  className = "",
}: {
  value: string;
  options: GlassSelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; width: number; maxHeight: number }>({
    top: 0,
    left: 0,
    width: 180,
    maxHeight: 260,
  });

  const selected = options.find(opt => opt.value === value);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const updatePosition = () => {
      if (!triggerRef.current) return;
      const rect = triggerRef.current.getBoundingClientRect();
      const desiredWidth = Math.max(rect.width, 160);
      const estimatedHeight = Math.min(270, options.length * 36 + 14);
      setPos(computePopoverPosition(rect, desiredWidth, estimatedHeight));
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open, options.length]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open || !menuRef.current) return;
    const active = menuRef.current.querySelector<HTMLElement>(".glass-select-option.selected");
    active?.scrollIntoView({ block: "nearest" });
  }, [open]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        className={`glass-select-trigger${open ? " is-open" : ""}${className ? ` ${className}` : ""}`}
        onClick={() => { if (!disabled) setOpen(prev => !prev); }}
      >
        <span className={selected ? "" : "is-placeholder"}>{selected?.label ?? placeholder}</span>
        <ChevronDown size={14} className="glass-select-chevron" />
      </button>

      {open && createPortal(
        <div
          ref={menuRef}
          role="listbox"
          aria-label={ariaLabel}
          className="glass-popover glass-select-menu"
          style={{ top: pos.top, left: pos.left, width: pos.width, maxHeight: pos.maxHeight }}
          onMouseDown={event => event.stopPropagation()}
        >
          {options.map(option => {
            const isSelected = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                className={`glass-select-option${isSelected ? " selected" : ""}`}
                onClick={() => {
                  onChange(option.value);
                  setOpen(false);
                  triggerRef.current?.focus();
                }}
              >
                <span>{option.label}</span>
                {isSelected && <Check size={13} />}
              </button>
            );
          })}
        </div>,
        document.body,
      )}
    </>
  );
}

export function GlassDateTimePicker({
  value,
  onChange,
  placeholder = "Select date & time",
  ariaLabel,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const hourListRef = useRef<HTMLDivElement>(null);
  const minuteListRef = useRef<HTMLDivElement>(null);

  const parsed = useMemo(() => parseLocalDateTime(value), [value]);
  const [viewCursor, setViewCursor] = useState(() => {
    const base = parsed ? new Date(parsed.year, parsed.month, 1) : new Date();
    return new Date(base.getFullYear(), base.getMonth(), 1);
  });

  useEffect(() => {
    if (open) {
      const base = parsed ? new Date(parsed.year, parsed.month, 1) : new Date();
      setViewCursor(new Date(base.getFullYear(), base.getMonth(), 1));
    }
  }, [open, parsed]);

  const [pos, setPos] = useState<{ top: number; left: number; width: number; maxHeight: number }>({
    top: 0,
    left: 0,
    width: 446,
    maxHeight: 370,
  });

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const updatePosition = () => {
      if (!triggerRef.current) return;
      const rect = triggerRef.current.getBoundingClientRect();
      setPos(computePopoverPosition(rect, 452, 368));
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const raf = window.requestAnimationFrame(() => {
      hourListRef.current?.querySelector<HTMLElement>(".glass-time-item.selected")?.scrollIntoView({ block: "center" });
      minuteListRef.current?.querySelector<HTMLElement>(".glass-time-item.selected")?.scrollIntoView({ block: "center" });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  const today = new Date();
  const todayKey = formatDateKey(today.getFullYear(), today.getMonth(), today.getDate());
  const selectedDateKey = parsed ? formatDateKey(parsed.year, parsed.month, parsed.day) : "";

  const currentHour24 = parsed?.hour24 ?? 9;
  const currentMinute = parsed?.minute ?? 0;
  const currentPeriod: "AM" | "PM" = currentHour24 >= 12 ? "PM" : "AM";
  const currentHour12 = currentHour24 % 12 === 0 ? 12 : currentHour24 % 12;

  const calendarDays = useMemo(() => {
    const first = new Date(viewCursor.getFullYear(), viewCursor.getMonth(), 1);
    const offset = (first.getDay() + 6) % 7;
    const start = new Date(first);
    start.setDate(1 - offset);
    return Array.from({ length: 42 }, (_, idx) => {
      const date = new Date(start);
      date.setDate(start.getDate() + idx);
      return date;
    });
  }, [viewCursor]);

  const commit = (year: number, month: number, day: number, hour24: number, minute: number) => {
    onChange(`${formatDateKey(year, month, day)}T${pad2(hour24)}:${pad2(minute)}`);
  };

  const pickDate = (date: Date) => {
    commit(date.getFullYear(), date.getMonth(), date.getDate(), currentHour24, currentMinute);
  };

  const pickTime = (hour12: number, minute: number, period: "AM" | "PM") => {
    const base = parsed
      ? { year: parsed.year, month: parsed.month, day: parsed.day }
      : { year: today.getFullYear(), month: today.getMonth(), day: today.getDate() };
    const hour24 = period === "AM" ? (hour12 === 12 ? 0 : hour12) : (hour12 === 12 ? 12 : hour12 + 12);
    commit(base.year, base.month, base.day, hour24, minute);
  };

  const formattedDisplay = parsed
    ? `${new Date(parsed.year, parsed.month, parsed.day).toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
      })} · ${pad2(currentHour12)}:${pad2(currentMinute)} ${currentPeriod}`
    : "";

  return (
    <>
      <div
        ref={triggerRef}
        className={`glass-datetime-trigger${open ? " is-open" : ""}${parsed ? " has-value" : ""}`}
      >
        <button
          type="button"
          className="glass-datetime-button"
          aria-label={ariaLabel}
          aria-expanded={open}
          onClick={() => setOpen(prev => !prev)}
        >
          <CalendarDays size={14} className="glass-datetime-icon" />
          <span className={formattedDisplay ? "" : "is-placeholder"}>{formattedDisplay || placeholder}</span>
        </button>
        {parsed && (
          <button
            type="button"
            className="glass-datetime-clear"
            aria-label="Clear date and time"
            title="Clear"
            onClick={event => {
              event.stopPropagation();
              onChange("");
            }}
          >
            <X size={13} />
          </button>
        )}
      </div>

      {open && createPortal(
        <div
          ref={popoverRef}
          className="glass-popover glass-datetime-popover"
          style={{ top: pos.top, left: pos.left, width: pos.width, maxHeight: pos.maxHeight }}
          onMouseDown={event => event.stopPropagation()}
        >
          <div className="glass-calendar-pane">
            <div className="glass-cal-header">
              <button
                type="button"
                className="glass-cal-nav"
                aria-label="Previous month"
                onClick={() => setViewCursor(new Date(viewCursor.getFullYear(), viewCursor.getMonth() - 1, 1))}
              >
                <ChevronLeft size={15} />
              </button>
              <strong>
                {viewCursor.toLocaleDateString(undefined, { month: "long", year: "numeric" })}
              </strong>
              <button
                type="button"
                className="glass-cal-nav"
                aria-label="Next month"
                onClick={() => setViewCursor(new Date(viewCursor.getFullYear(), viewCursor.getMonth() + 1, 1))}
              >
                <ChevronRight size={15} />
              </button>
            </div>

            <div className="glass-cal-weekdays">
              {["M", "T", "W", "T", "F", "S", "S"].map((label, idx) => (
                <span key={idx}>{label}</span>
              ))}
            </div>

            <div className="glass-cal-grid">
              {calendarDays.map(date => {
                const key = formatDateKey(date.getFullYear(), date.getMonth(), date.getDate());
                const outside = date.getMonth() !== viewCursor.getMonth();
                const isToday = key === todayKey;
                const isSelected = key === selectedDateKey;
                return (
                  <button
                    key={key}
                    type="button"
                    className={`glass-cal-day${outside ? " outside" : ""}${isToday ? " today" : ""}${isSelected ? " selected" : ""}`}
                    onClick={() => {
                      pickDate(date);
                      if (outside) setViewCursor(new Date(date.getFullYear(), date.getMonth(), 1));
                    }}
                  >
                    {date.getDate()}
                  </button>
                );
              })}
            </div>

            <div className="glass-cal-footer">
              <button
                type="button"
                className="glass-cal-pill"
                onClick={() => {
                  const nowDate = new Date();
                  setViewCursor(new Date(nowDate.getFullYear(), nowDate.getMonth(), 1));
                  pickDate(nowDate);
                }}
              >
                Today
              </button>
              {parsed && (
                <button
                  type="button"
                  className="glass-cal-pill ghost"
                  onClick={() => {
                    onChange("");
                    setOpen(false);
                  }}
                >
                  Clear
                </button>
              )}
            </div>
          </div>

          <div className="glass-time-pane">
            <div className="glass-time-header">
              <Clock3 size={13} />
              <span>{pad2(currentHour12)}:{pad2(currentMinute)} {currentPeriod}</span>
            </div>

            <div className="glass-time-columns">
              <div ref={hourListRef} className="glass-time-col" role="listbox" aria-label="Hours">
                {Array.from({ length: 12 }, (_, idx) => idx + 1).map(hour12 => (
                  <button
                    key={hour12}
                    type="button"
                    role="option"
                    aria-selected={currentHour12 === hour12}
                    className={`glass-time-item${currentHour12 === hour12 ? " selected" : ""}`}
                    onClick={() => pickTime(hour12, currentMinute, currentPeriod)}
                  >
                    {pad2(hour12)}
                  </button>
                ))}
              </div>

              <div ref={minuteListRef} className="glass-time-col" role="listbox" aria-label="Minutes">
                {Array.from({ length: 60 }, (_, idx) => idx).map(minute => (
                  <button
                    key={minute}
                    type="button"
                    role="option"
                    aria-selected={currentMinute === minute}
                    className={`glass-time-item${currentMinute === minute ? " selected" : ""}`}
                    onClick={() => pickTime(currentHour12, minute, currentPeriod)}
                  >
                    {pad2(minute)}
                  </button>
                ))}
              </div>

              <div className="glass-time-period" role="group" aria-label="AM or PM">
                {(["AM", "PM"] as const).map(period => (
                  <button
                    key={period}
                    type="button"
                    className={`glass-period-btn${currentPeriod === period ? " selected" : ""}`}
                    onClick={() => pickTime(currentHour12, currentMinute, period)}
                  >
                    {period}
                  </button>
                ))}
              </div>
            </div>

            <div className="glass-time-quick">
              {[0, 15, 30, 45].map(min => (
                <button
                  key={min}
                  type="button"
                  className={currentMinute === min ? "selected" : ""}
                  onClick={() => pickTime(currentHour12, min, currentPeriod)}
                >
                  :{pad2(min)}
                </button>
              ))}
            </div>

            <button type="button" className="glass-time-done" onClick={() => setOpen(false)}>
              Done
            </button>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
