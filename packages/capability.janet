(import portable-agents/protocol :as wire)

(defn invoke [target value]
  (def config (dyn :capability/config))
  (def child (os/spawn (config :command) :pd {:in :pipe :out :pipe :err stderr}))
  (def exited (ev/chan))
  (ev/go (fn [] (os/proc-wait child)) nil exited)
  (def reader (wire/reader (child :out)))
  (defer (do (ev/close (child :in)) (ev/close (child :out)))
    (with-dyns [:pa/limits (merge (dyn :pa/limits) {"frameBytes" (min ((dyn :pa/limits) "frameBytes") (config :maximumBytes))})]
      (def operation (fiber/new (fn []
        (wire/send (child :in) {:scope (config :scope) :operation (dyn :capability/operation) :target target
                              :input value :presentation (dyn :capability/presentation [])})
        (ev/close (child :in))
        (def frame (wire/receive reader))
        (assert frame "Capability closed without an outcome")
        (when (has-key? frame "error")
          (error (postwalk |(if (dictionary? $) (tabseq [[key value] :in (pairs $)] (keyword key) value) $) (frame "error"))))
        (assert (has-key? frame "value") "Capability sent no value")
        (assert (not (wire/receive reader)) "Capability sent trailing output")
        (ev/take exited)
        (assert (= 0 (child :return-code)) "Capability failed; effects may have happened")
        (postwalk (fn [value] (cond (= value :null) nil (dictionary? value) (tabseq [[key item] :in (pairs value)] (keyword key) item) value)) (frame "value"))) :i))
      (when (> (config :timeoutMs) 0) (ev/deadline (/ (config :timeoutMs) 1000) nil operation))
      (resume operation))))
