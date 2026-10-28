(import ./capability)

(defn self
  "(self request) invokes this configured peer's public self entry under its own identity and grants. Supply :text or explicitly permitted :code. Returns target coordinates and outcome."
  [request]
  (capability/invoke ((dyn :capability/config) :target) request))
