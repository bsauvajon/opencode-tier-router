# Design — User feedback on routing

Date: 2026-11-30

Status: approved on 2026-11-30; amended on 2026-12-01 per user decision

## Goal

Make the chosen model and tier visible, as well as their changes, in OpenCode
Desktop and terminal. Allow optionally confirming changes, without modifying
OpenCode or adding a panel. Standalone web does not receive informational
notification from the router. The router continues to select a model and a
variant within the same provider; it does not automatically retry a response
judged insufficient.

## Setting and behavior

- New global setting `feedback` in the existing configuration file:
  `"information"` by default, or `"confirmation"`. An old file without this key
  keeps information mode. Expose the setting in the existing Desktop settings;
  the file remains usable from web and terminal.
- This setting is distinct from `mode` (`auto`, `shadow`, `off`). In `shadow`,
  flag a possible simulation as such, without confirmation of a change not
  applied; in `off`, no new routing or confirmation.
- The information covers the first choice and changes, not each unchanged step.
  It names tier, model and variant; for a change, it specifies the old and new
  tier and the available reason, notably budget, capacity, forcing or heuristic
  fallback. Do not invent a precise cost.
- In information, keep the current routing policy, including automatic tasks
  using the cheapest tier.
- In confirmation, any proposed change of tier, model or variant requires
  confirmation before application, including a change forced by `tier_router`
  or proposed because of budget or capacity. The initial fallback tier
  constitutes the base as long as no other has been applied: if the first choice
  differs from it, it is subject to confirmation.
- Forcing does not immediately change the model: the confirmation occurs at its
  effective application. The tool response distinguishes a recorded request
  from a change already applied.
- In confirmation only, `compaction`, `title` and `generate` use the current
  tier, without modifying it and without an additional request. This may cost
  more than the current policy.

## Display

Desktop and terminal receive toasts specific to the session at the first choice
and at changes. The Desktop GUI and the TUI extension are two distinct entry
points, consuming RPC events from the server plugin. No new panel and no call to
the model to produce this information.

Standalone web does not load GUI extensions; in information mode, it therefore
receives neither toast nor conversational summary. In confirmation mode, the
native change form remains displayed by the OpenCode clients that support forms,
including web; this does not constitute an information stream about decisions
that do not change the tier.

Security decision: do not inject a summary into the conversation. A static
analysis of the OpenCode 2.4.2 path indicates that a `session.prompt` with
`delivery: "steer"` can be admitted into the inbox after `session.wait`, then
lead to a model step when the current response ends. The runtime reproduction
was not executed; the possibility of safe delivery is therefore not established.
Any other web notification mechanism is outside this design and will require a
new approved study.

## Confirmation

Use a native OpenCode form, containing the two tiers, their models and variants,
the known reason, the accept/refuse choices and the delay. The form is
independent of OpenCode permission auto-approval.

| Result | Behavior |
| --- | --- |
| Accept | Apply the proposal. |
| Refuse or close | Keep the current tier and continue on it. |
| No response after 60 seconds | Accept automatically. The delay starts at the server-side creation confirmation, not at display. |
| Creation impossible, wrong server or communication error | Keep the current tier and report the error; do not conflate the error with an expiration. |
| Session stop before application | Invalidate the proposal; no late change. |

A refusal to descend may exceed the estimated budget, including its upper bound.
A refusal to ascend requested by capacity also keeps the current model: the
request may then fail if it cannot handle the context. Do not mask this error or
change model without agreement.

Native responses and cancellations are not atomic. A single terminal decision is
taken by a local arbiter: the first **processed** decision wins. A refusal clicked
before the end but processed after expiration may therefore be ignored. The form
is then canceled in a targeted manner; a failure may leave it displayed. Late
responses and delays never modify the tier. Proposals from the same session are
coordinated to avoid double questions and contradictory decisions; sessions
remain independent.

## Integration and state

- The plugin context does not directly provide forms. For the shared service, use
  the public client `@opencode/client` and `Service.discover` / `Service.headers`,
  then verify that the discovered server is indeed the plugin's host before any
  mutation. Never log credentials. Subscribe to native form events before its
  creation; filter by session and form. The presentation of a question via
  `metadata.kind = "question"` is verified in the OpenCode 2.4.2 code, but is not
  a general guarantee of the API.
- In standard `--standalone`, the address and authentication of the private
  server are not provided to the plugin: do not connect by mistake to another
  service. Confirmation is then unavailable and the current tier is kept. An
  embedded SDK host without HTTP would require an explicit integration of the
  application, outside this scope.
- Waiting for the form, its delay and the application remain tied to the active
  execution and its interruption. After stop or reload, invalidate old proposals
  and clean up their forms as best as possible; an old deadline never becomes an
  agreement after restart.
- "Applied" here designates the model selected by Tier Router in its resolution
  hook; this proves neither its execution nor the final choice after the
  following hooks or plugins. The identity of the current tier follows this
  selection, not only an index likely to change after reordering of the
  configuration. Keep per session the metadata necessary for its resumption,
  without prompts or tool outputs. A configuration change must not produce a
  silent substitution. If the previous tier cannot be found during a resumption,
  report the situation and do not select another tier without confirmation.
- Keep the existing validation, capacity and error protections. The log remains
  limited to metadata; distinguish proposal, decision, selection by Tier Router
  and error without including the content of messages.
- An interruption or crash between the durable `applying` intention and the
  durable selection checkpoint leaves an ambiguous state that blocks the
  following transitions; never convert it into an assumed selection or refusal.
- Storage failure after the final checkpoint: the valid durable state is
  authoritative. If the selection write committed then rejects and the
  restoration of `applying` also fails, resumption considers `selected` as the
  router's selection and not as an ambiguous state. Only a durable `applying`
  state blocks. Assumed trade-off (user arbitration of 2026-12-01): it avoids a
  definitive blockage when restoration of the conservative marker is impossible,
  without claiming to prove the execution nor the final model after the other
  hooks.

## Verification and documentation

- Router tests: first choice, ascents and descents, variants, forcing, absence of
  confirmation when nothing changes, `shadow` and `off` modes, automatic tasks,
  refusal despite budget or capacity, resumption and configuration modifications.
  Verify the compatibility of old config files.
- Form cycle tests: response, closing, delay, race arbitration, stop, reload,
  network error, other server, multiple sessions and absence of late mutation.
  Test the targeted cleanup and document its best-effort nature.
- Notification tests: correct recipient per session, toast content, absence of
  duplicate for an unchanged tier, closing/unsubscription and reconnection.
  Verify the GUI and TUI exports and the absence of publication of a
  conversational message.
- Interactive verification with Desktop and terminal on OpenCode 2.4.2: toasts,
  form response, delay and stop. Also verify in web that the native confirmation
  form works, and that in information mode no toast or summary is published. Do
  not present these trials as performed if they are impossible in the
  development environment.
- Update `README.md` and `README.fr.md`, rebuild the GUI bundle tracked by the
  repository, and document the limits: absence of web informational feedback,
  form independent of auto-approval, shared service, delay race, risk of budget
  overrun and dependence on experimental APIs.

## Out of scope

Conversational summary/message, web toast, additional web panel, modification of
OpenCode, native permission confirmation, setting of a customizable delay,
multi-provider routing, automatic retry and recovery of secrets by undocumented
means.
