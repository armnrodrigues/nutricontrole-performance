export async function onRequestGet({ data, env }) {
  // v65 · QA 10 C-32 (V-10): versão das funções do site, mostrada em Ajustes › Sobre o app
  return Response.json({ ok: true, ver: '2026-11-29', email: data.user?.email || '', ai: !!env.ANTHROPIC_API_KEY });
}
