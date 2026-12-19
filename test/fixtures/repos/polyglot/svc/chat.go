package svc

const DefaultModel = "gpt-4o-mini"

// FineTuned keeps the tuned support model.
var FineTuned = "ft:gpt-4o-2024-08-06:acme::abc123"

func modelFor(tier string) string {
	if tier == "pro" {
		return "gpt-4.1"
	}
	return DefaultModel
}
