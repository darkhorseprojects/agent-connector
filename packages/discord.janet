(import portable-agents/src/protocol :as wire)

(defn- invoke [value]
  (def config (dyn :capability/config))
  (def child (os/spawn (config :command) :pd {:in :pipe :out :pipe :err stderr}))
  (def exited (ev/chan))
  (ev/go (fn [] (os/proc-wait child)) nil exited)
  (def reader (wire/reader (child :out)))
  (defer (do (ev/close (child :in)) (ev/close (child :out)))
    (with-dyns [:pa/limits (merge (dyn :pa/limits)
                                  {"frameBytes" (min ((dyn :pa/limits) "frameBytes") (config :maximumBytes))})]
      (ev/with-deadline (/ (config :timeoutMs) 1000)
        (wire/send (child :in) {:scope (config :scope) :input value :presentation (dyn :capability/presentation [])})
        (ev/close (child :in))
        (def frame (wire/receive reader))
        (assert frame "Discord capability closed without an outcome")
        (when (has-key? frame "error")
          (error (postwalk |(if (dictionary? $) (tabseq [[key value] :in (pairs $)] (keyword key) value) $) (frame "error"))))
        (assert (has-key? frame "value") "Discord capability sent no value")
        (assert (not (wire/receive reader)) "Discord capability sent trailing output")
        (ev/take exited)
        (assert (= 0 (child :return-code)) "Discord capability failed; effects may have happened")
        (postwalk (fn [value]
                    (cond (= value :null) nil (dictionary? value) (tabseq [[key item] :in (pairs value)] (keyword key) item) value))
                  (frame "value"))))))

(each [name operation fields doc]
  [["context" "context" [] "(discord/context) — Current principal and channel."]
   ["list-messages" "listMessages" [:limit :before] "(discord/list-messages limit before) — Recent channel messages; before may be nil."]
   ["get-message" "getMessage" [:message] "(discord/get-message id) — Read a message in the current channel."]
   ["create-message" "createMessage" [:content] "(discord/create-message text) — Send text to the current channel."]
   ["edit-message" "editMessage" [:message :content] "(discord/edit-message id text) — Edit a message created by this request."]
   ["delete-message" "deleteMessage" [:message] "(discord/delete-message id) — Delete a message created by this request."]
   ["add-reaction" "addReaction" [:message :emoji] "(discord/add-reaction id emoji) — React to the inquiry or an owned message."]
   ["remove-reaction" "removeReaction" [:message :emoji] "(discord/remove-reaction id emoji) — Remove this bot's reaction."]]
  (put (curenv) (symbol name)
       @{:doc doc :value (fn [& args]
                           (assert (= (length fields) (length args)) "invalid Discord capability arity")
                           (invoke (table :type operation ;(interleave fields args))))}))
