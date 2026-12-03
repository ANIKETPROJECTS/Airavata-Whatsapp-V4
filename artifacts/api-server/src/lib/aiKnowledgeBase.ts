const OPENAI_API = "https://api.openai.com/v1";
const INDEX_TIMEOUT_MS = 45_000;

type OpenAIObject = { id?: string; status?: string; error?: { message?: string } };

async function requestJson(
  apiKey: string,
  path: string,
  init: RequestInit,
): Promise<OpenAIObject> {
  const response = await fetch(`${OPENAI_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(init.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
      ...init.headers,
    },
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json().catch(() => ({})) as OpenAIObject;
  if (!response.ok && !(init.method === "DELETE" && response.status === 404)) {
    throw new Error(`OpenAI knowledge store request failed (${response.status})`);
  }
  return data;
}

async function deleteQuietly(apiKey: string, path: string): Promise<void> {
  try {
    await requestJson(apiKey, path, { method: "DELETE" });
  } catch {
    // Cleanup is best-effort; never log or expose the API key or uploaded text.
  }
}

export async function createAiKnowledgeBase(
  apiKey: string,
  knowledge: string,
): Promise<{ vectorStoreId: string; fileId: string }> {
  let fileId: string | undefined;
  let vectorStoreId: string | undefined;
  try {
    const fileForm = new FormData();
    fileForm.append("purpose", "assistants");
    fileForm.append(
      "file",
      new Blob([knowledge], { type: "text/plain" }),
      "business-information.txt",
    );
    const file = await requestJson(apiKey, "/files", { method: "POST", body: fileForm });
    fileId = file.id;
    if (!fileId) throw new Error("OpenAI did not return a file ID");

    const store = await requestJson(apiKey, "/vector_stores", {
      method: "POST",
      body: JSON.stringify({
        name: "ATwassup Smart Bot knowledge",
      }),
    });
    vectorStoreId = store.id;
    if (!vectorStoreId) throw new Error("OpenAI did not return a vector store ID");

    const attached = await requestJson(apiKey, `/vector_stores/${vectorStoreId}/files`, {
      method: "POST",
      body: JSON.stringify({ file_id: fileId }),
    });
    if (attached.status === "failed") throw new Error("OpenAI could not index the business information");

    const deadline = Date.now() + INDEX_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const status = await requestJson(
        apiKey,
        `/vector_stores/${vectorStoreId}/files/${fileId}`,
        { method: "GET" },
      );
      if (status.status === "completed") return { vectorStoreId, fileId };
      if (status.status === "failed" || status.status === "cancelled") {
        throw new Error("OpenAI could not index the business information");
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error("OpenAI indexing timed out");
  } catch (error) {
    if (vectorStoreId) await deleteQuietly(apiKey, `/vector_stores/${vectorStoreId}`);
    if (fileId) await deleteQuietly(apiKey, `/files/${fileId}`);
    throw error;
  }
}

export async function deleteAiKnowledgeBase(
  apiKey: string,
  vectorStoreId?: string,
  fileId?: string,
): Promise<void> {
  if (vectorStoreId) await requestJson(apiKey, `/vector_stores/${vectorStoreId}`, { method: "DELETE" });
  if (fileId) await requestJson(apiKey, `/files/${fileId}`, { method: "DELETE" });
}
