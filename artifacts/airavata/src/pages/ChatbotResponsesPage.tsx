import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Loader2 } from 'lucide-react';
import { api } from '../lib/api';
import type { ChatbotFlowSummary } from '../components/chatbot/ChatbotFlowLibrary';

type ChatbotResponse = {
  id: string;
  submittedAt: string;
  answers: Record<string, unknown>;
  contact: { id: string; name: string; phone: string };
};

type ResponseField = { key: string; label: string };

const CONTACT_FIELD_KEYS = new Set(['customer_name', 'full_name', 'phone_number']);

function formatSubmittedAt(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

function formatAnswer(value: unknown) {
  if (value === null || value === undefined || String(value).trim() === '') return '—';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

export default function ChatbotResponsesPage({
  flow,
  onBack,
}: {
  flow: ChatbotFlowSummary;
  onBack: () => void;
}) {
  const { data, isPending, isError, error, refetch } = useQuery({
    queryKey: ['chatbot-responses', flow.id],
    queryFn: () => api.get<{
      responses: ChatbotResponse[];
      responseFields: ResponseField[];
    }>(`/chatbot/flows/${flow.id}/responses?limit=100`),
    refetchInterval: 5_000,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
    refetchOnReconnect: 'always',
  });
  const fields = (data?.responseFields ?? []).filter(field => !CONTACT_FIELD_KEYS.has(field.key));
  const columnCount = 3 + fields.length;

  return (
    <div className="chatbot-page flex h-full min-h-0 flex-col overflow-hidden bg-white">
      <header className="flex min-h-[68px] shrink-0 items-center gap-3 border-b border-gray-200 bg-white px-4 py-3 md:px-6">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to chatbots"
          data-testid="button-back-from-chatbot-responses"
          className="inline-flex h-10 shrink-0 items-center gap-2 border border-gray-300 bg-white px-3 text-sm font-medium text-gray-700 transition-colors hover:border-primary/40 hover:bg-primary/5 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          <ArrowLeft className="h-4 w-4" />
          <span>All chatbots</span>
        </button>
        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-[0.12em] text-primary">Responses</p>
          <h1 className="truncate text-base font-semibold text-gray-900">{flow.name}</h1>
        </div>
      </header>

      <main className="min-h-0 flex-1 overflow-auto">
        {isError ? (
          <div className="flex h-48 flex-col items-center justify-center gap-3 text-sm text-rose-700">
            <p>Could not load responses: {error instanceof Error ? error.message : 'Please try again.'}</p>
            <button type="button" onClick={() => void refetch()} className="font-medium underline">Retry</button>
          </div>
        ) : (
          <div className="w-full overflow-x-auto">
            <table className="w-full min-w-max border-collapse text-left" data-testid="table-chatbot-responses">
              <thead className="sticky top-0 z-10 bg-white">
                <tr className="border-b border-gray-200">
                  <th className="whitespace-nowrap px-5 py-3 text-sm font-semibold text-gray-600">Customer</th>
                  <th className="whitespace-nowrap px-5 py-3 text-sm font-semibold text-gray-600">WhatsApp number</th>
                  {fields.map(field => (
                    <th key={field.key} className="whitespace-nowrap px-5 py-3 text-sm font-semibold text-gray-600">
                      {field.label}
                    </th>
                  ))}
                  <th className="whitespace-nowrap px-5 py-3 text-sm font-semibold text-gray-600">Submitted</th>
                </tr>
              </thead>
              <tbody>
                {isPending ? (
                  <tr><td colSpan={columnCount} className="px-5 py-8 text-center text-sm text-gray-500">
                    <span className="inline-flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" />Loading responses…</span>
                  </td></tr>
                ) : !data?.responses.length ? (
                  <tr><td colSpan={columnCount} className="px-5 py-8 text-center text-sm text-gray-500">
                    No completed submissions yet.
                  </td></tr>
                ) : data.responses.map(response => (
                  <tr key={response.id} data-testid={`row-chatbot-response-${response.id}`} className="border-b border-gray-100 align-top text-sm text-gray-700 hover:bg-gray-50/70">
                    <td className="max-w-[240px] break-words px-5 py-4 font-medium text-gray-900">
                      {formatAnswer(response.answers.customer_name ?? response.answers.full_name ?? response.contact.name)}
                    </td>
                    <td className="whitespace-nowrap px-5 py-4 text-gray-600">
                      {formatAnswer(response.answers.phone_number ?? response.contact.phone)}
                    </td>
                    {fields.map(field => (
                      <td key={field.key} className="max-w-[320px] whitespace-pre-wrap break-words px-5 py-4">
                        {formatAnswer(response.answers[field.key])}
                      </td>
                    ))}
                    <td className="whitespace-nowrap px-5 py-4 text-gray-500">
                      {formatSubmittedAt(response.submittedAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </main>
    </div>
  );
}
