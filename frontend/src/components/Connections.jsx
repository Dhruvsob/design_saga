import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import {
  ArrowClockwise, ArrowSquareOut, CalendarBlank, Envelope, Lightning, MapPin, PaperPlaneTilt,
  ShieldCheck, WhatsappLogo,
} from "@phosphor-icons/react";
import api from "../lib/api";
import { errText } from "../lib/errors";
import { formatDateTime } from "../lib/format";
import { cardState, connectionsSummary, everyText, jobState } from "../lib/connections";

// Connections (2026-12-04): one place that says whether email, Google Calendar,
// WhatsApp, the attendance map, the automatic jobs and security are working,
// and what to do when one is not. Everything shown here is free to run.
const ICONS = {
  email: Envelope, google_calendar: CalendarBlank, whatsapp: WhatsappLogo,
  maps: MapPin, automation: Lightning, security: ShieldCheck,
};
const LINK_LABEL = {
  "/calendar": "Open Calendar", "/clients": "Open Clients",
  "/attendance": "Open Attendance", "/settings/audit": "Open Audit Log",
};

function factValue(fact) {
  if (fact.kind === "datetime") return fact.value ? formatDateTime(fact.value) : "Not yet";
  return fact.value ?? "—";
}

export default function Connections() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [testing, setTesting] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const { data: d } = await api.get("/system/connections");
      setData(d); setError("");
    } catch (e) {
      setError(errText(e, "Could not check the connections."));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, []);

  const sendTest = async () => {
    setTesting(true);
    try {
      const { data: d } = await api.post("/notifications/test-email");
      toast.success(`Test email sent to ${d?.sent_to || "your address"}. Check the inbox (and spam) in a minute.`);
    } catch (e) {
      toast.error(errText(e, "Could not send the test email"));
    } finally {
      setTesting(false);
    }
  };

  if (error && !data) {
    return (
      <div className="card-flat p-6" role="alert" data-testid="connections-error">
        <div className="font-semibold">{error}</div>
        <button type="button" className="btn-ghost mt-3" onClick={load}><ArrowClockwise size={14} /> Try again</button>
      </div>
    );
  }
  if (!data) return <div className="card-flat p-6 text-sm text-[var(--ink-3)]">Checking the connections…</div>;

  return (
    <div className="space-y-5" data-testid="connections">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="text-sm font-semibold">{connectionsSummary(data.cards)}</div>
          <div className="text-xs text-[var(--ink-3)] mt-0.5">
            Checked {formatDateTime(data.checked_at)}. Every service here is free; nothing paid is connected.
          </div>
        </div>
        <button type="button" className="btn-ghost" onClick={load} disabled={loading} data-testid="connections-refresh">
          <ArrowClockwise size={14} className={loading ? "animate-spin" : ""} /> {loading ? "Checking…" : "Check again"}
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {data.cards.map((card) => {
          const Icon = ICONS[card.key] || Lightning;
          const state = cardState(card.state);
          return (
            <section key={card.key} className="card-flat p-5 flex flex-col" aria-labelledby={`conn-${card.key}`}
                     data-testid={`connection-${card.key}`}>
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Icon size={20} className="text-[var(--accent-strong)]" aria-hidden="true" />
                  <h3 id={`conn-${card.key}`} className="font-display font-bold text-lg">{card.title}</h3>
                </div>
                <span className={`status-chip ${state.chip}`} data-testid={`connection-${card.key}-state`}>{state.label}</span>
              </div>
              <p className="text-sm text-[var(--ink-2)] mt-2">{card.summary}</p>

              {card.facts?.length > 0 && (
                <dl className="grid grid-cols-2 gap-x-4 gap-y-2 mt-4 text-xs">
                  {card.facts.map((f) => (
                    <div key={f.label} className="min-w-0">
                      <dt className="text-[var(--ink-3)]">{f.label}</dt>
                      <dd className="font-semibold tabular text-[var(--ink)]">{factValue(f)}</dd>
                    </div>
                  ))}
                </dl>
              )}

              {card.key === "automation" && (
                <div className="mt-4 border border-[var(--line)] rounded-md overflow-hidden" data-testid="connection-jobs">
                  <table className="w-full text-xs">
                    <thead className="bg-[var(--surface-2)] text-[var(--ink-3)]">
                      <tr><th className="text-left p-2 font-semibold">Job</th><th className="text-left p-2 font-semibold">Runs</th>
                        <th className="text-left p-2 font-semibold">Last done</th><th className="p-2"><span className="sr-only">State</span></th></tr>
                    </thead>
                    <tbody>
                      {data.jobs.map((job) => {
                        const js = jobState(job.state);
                        return (
                          <tr key={job.key} className="border-t border-[var(--line)]">
                            <td className="p-2">{job.label}</td>
                            <td className="p-2 text-[var(--ink-2)] whitespace-nowrap">{everyText(job.every_minutes)}</td>
                            <td className="p-2 text-[var(--ink-2)] whitespace-nowrap">{job.last_success_at ? formatDateTime(job.last_success_at) : "Not yet"}</td>
                            <td className="p-2 text-right"><span className={`status-chip ${js.chip}`}>{js.label}</span></td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              <div className="mt-auto pt-4 flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] text-[var(--ink-3)]">{card.how}</span>
                <div className="flex flex-wrap gap-2">
                  {card.can_test && (
                    <button type="button" className="btn-ghost !h-8 text-xs" onClick={sendTest} disabled={testing}
                            data-testid="connections-test-email">
                      <PaperPlaneTilt size={13} /> {testing ? "Sending…" : "Send me a test email"}
                    </button>
                  )}
                  {card.link && (
                    <Link to={card.link} className="btn-ghost !h-8 text-xs">
                      <ArrowSquareOut size={13} /> {LINK_LABEL[card.link] || "Open"}
                    </Link>
                  )}
                </div>
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
