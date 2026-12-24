---
name: homeassistant
description: Use when controlling or inspecting a Home Assistant smart home via ha_* tools.
---
# Home Assistant

- Use `ha_list_entities` / `ha_get_state` to inspect devices before changing anything.
- Use `ha_list_services` to confirm a service exists before calling `ha_call_service`.
- `ha_call_service` changes home state (lights, locks, climate, scripts); prefer the least invasive service and report the entity_id + result.
- If HA_URL/HA_TOKEN is missing, tell the user to configure them (never ask for the token in chat).
- Event-driven automations arrive as `Home Assistant event <event_type>` messages; reply concisely with what you did.
