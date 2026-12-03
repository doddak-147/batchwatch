const tool = {
  name: 'batchwatch_scheduled_check',
  description: 'Run the owner-authorized independent BatchWatch safety check, or inspect its readiness.',
  inputSchema: {
    type: 'object',
    properties: { mode: { type: 'string', enum: ['status', 'run'] } },
    required: ['mode'],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

export async function siteScheduler(input, caller, ownerEmail, operations, tick) {
  const { id, method, params } = input ?? {};
  const reply = (result) => ({ jsonrpc: '2.0', id: id ?? null, result });
  const error = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  const content = (value, isError = false) => reply({
    content: [{ type: 'text', text: JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  });

  if (method === 'server/discover') return reply({ supportedVersions: ['2026-07-28'], capabilities: { tools: {} } });
  if (method === 'tools/list') return reply({ tools: [tool] });
  if (method !== 'tools/call' || params?.name !== tool.name) return error(-32601, 'Unknown method or tool');
  if (!caller.id) return content({ status: 'authentication_required' }, true);
  const owner = ownerEmail && caller.email?.toLowerCase() === ownerEmail.toLowerCase();

  const mode = params.arguments?.mode;
  if (mode === 'status') {
    if (!ownerEmail) return content({ status: 'owner_configuration_required' }, true);
    if (!owner) return content({ status: 'owner_authorization_required' }, true);
    const status = await operations();
    return content({ status: 'ready', fallback: status.checks.fallback ?? null, heartbeat: status.heartbeat });
  }
  if (mode !== 'run') return error(-32602, 'Select status or run');
  if (!owner) return content({ status: 'owner_authorization_required' }, true);
  const status = await tick();
  return content({
    status: 'checked', checked_at: status.checks.fallback.checked_at,
    successful_slots: status.successful_slots, latest_success_at: status.latest_success_at,
  });
}
