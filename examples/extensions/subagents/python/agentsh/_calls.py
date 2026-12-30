"""The calls a workflow makes: run, Agent, race and checkpoint."""
import asyncio
import functools
import hashlib
import inspect
import json

from . import _host, _shapes
from ._positions import Position, here, start


def run(task, *, agent=None, returns=None, tools=None, system=None, model=None, thinking=None, label=None, write=None,
        max_steps=None, live=None, provider=None, env=None, context_tokens=None, on_cut=None, role=None,
        priority=None):
    """Give `task` to an agent and get its answer.

    The agent starts working straight away, and the call returns an awaitable for the answer, so
    several can run at once:

        first, second = await asyncio.gather(run("..."), run("..."))

    agent     a named agent ("explore", "reviewer", "worker", ...); leave it out for a plain one
    returns   a dataclass, and the answer comes back as an instance of it instead of as text
    tools     the tools a plain agent may use ([] for none)
    system    a plain agent's role and rules
    role      a role from the agent-sh settings (subagents.roles) or the run's config.roles: its model, provider and
              thinking.  Name roles, not models, in programs; `model=` and `thinking=` given here still win
    model, thinking, label   override the agent's model ("provider:model" names its provider), its reasoning effort,
              and its name in progress lines
    provider  another configured provider for this agent (e.g. "codex"; needs model): one workflow can mix providers
    write     paths the agent may write (files under them); [] makes it read-only.  Inside the run's sandbox, which
              stays the boundary: this catches an agent writing into the wrong tree (a reviewer saving scratch
              files into the code it reviews), not a determined escape.
    max_steps the most tool-using steps this run may take (default: config maxIterations)
    live      a file the workflow rewrites while the agent works: re-read before every model call and shown to the
              agent as current state (time, notes, new facts), outside the cached prompt; missing or empty adds nothing
    env       shell text run before every shell command of this agent ("source env.sh >/dev/null; export X=1; umask 077"):
              its environment, which it then cannot forget to set up
    context_tokens   compact the run once its prompt passes this many tokens (old tool output is cleared: the agent can
              read the file or run the command again), instead of only near the model's context window
    on_cut    with `returns`: an agent stopped at its step limit or token budget before submitting raises RunCut
              (default), or with "extract" a model rebuilds the shape from its partial text

    A run that fails raises RunError (RunCut, a subclass, when it was cut before submitting).
    """
    position = here()
    spec = _spec(task, agent, returns, tools=tools, system=system, model=model, thinking=thinking, label=label,
                 write=_paths(write), maxSteps=max_steps, live=live, provider=provider, env=env,
                 contextTokens=context_tokens, onCut=on_cut, role=role, priority=priority)
    return _answer(spec, position.next(), position, returns)


def event(kind, **data):
    """Record what the program decided or measured, as one line of the run's events.jsonl:

        event("check", worker="port", ok=False, round=2, feedback=tail)

    Agents' steps are already in their transcripts; this is for the program's side (a check's result, a round, a
    promotion, a refusal), so a run can be read afterwards from one place.  Values must be plain data."""
    _host.link().send("event", name=str(kind), data=data)


class Agent:
    """An agent you keep talking to: every `ask` continues the same conversation.

        worker = Agent("worker")
        draft = await worker.ask("Write the function described in SPEC.md.")
        final = await worker.ask(f"The tests fail:\\n{output}\\nFix it.")

    The options are the same as for `run` and apply to every turn.
    """

    def __init__(self, name=None, *, tools=None, system=None, model=None, thinking=None, label=None, write=None, live=None,
                 provider=None, env=None, context_tokens=None, history_from=None, role=None):
        self._name = name
        self._options = dict(tools=tools, system=system, model=model, thinking=thinking, label=label, role=role,
                             write=_paths(write),
                             live=live, provider=provider, env=env, contextTokens=context_tokens,
                             historyFrom=(dict(run=str(history_from[0]), conversation=str(history_from[1]))
                                          if history_from else None))
        self._id = here().next()
        self._turns = 0
        self._last_turn = None

    def ask(self, task, *, returns=None, model=None, thinking=None, label=None, max_steps=None, provider=None,
            on_cut=None, role=None, priority=None):
        """Say `task` to the agent and get its answer. Turns happen one at a time, in the order asked.
        A turn cut before submitting its `returns` shape raises RunCut; its steps stay in the conversation."""
        position = here()
        overrides = {name: value for name, value in dict(model=model, thinking=thinking, label=label,
                                                         maxSteps=max_steps, provider=provider,
                                                         onCut=on_cut, priority=priority).items() if value is not None}
        options = dict(self._options)
        if model is not None and provider is None:
            options.pop("provider", None)     # a turn's model names its own provider ("codex:gpt-6-luna"), or the run's
        if role is not None:
            for key in ("model", "provider", "thinking"):
                options.pop(key, None)        # a turn's role replaces the agent's model choice
            options["role"] = role
        spec = _spec(task, self._name, returns, **{**options, **overrides})
        self._turns += 1
        turn_id, previous = f"{self._id}:{self._turns}", self._last_turn

        async def turn():
            if previous is not None:
                await asyncio.wait([previous])
            return await _answer(spec, turn_id, position, returns, conversation=self._id)

        self._last_turn = start(turn(), position)
        return self._last_turn

    @property
    def id(self):
        """This conversation's id within the run.  Save it with `run_id()`; a later run continues the conversation
        with `Agent(history_from=(run, id))`: its first turn starts from everything this agent said and did,
        including a turn that was cut (an epoch's end, a restart, an outage) up to its last complete step."""
        return self._id

    def steer(self, text):
        """A message for the agent while it works (a correction, a fact, "wrap up"): delivered once, between its tool
        rounds, as a user message that stays in the conversation.  If it is idle, it leads its next turn's work.
        Unlike `live`, it is not re-read on every call, and its delivery is logged in the transcript."""
        _host.link().send("steer", session=self._id, text=str(text))

    async def steers(self):
        """The steers this agent has received so far, in order: the program's `steer()` texts and, with the run's
        `steerDir`, the overseer's `<label>.steer.md` files.  For showing a reviewer what the agent was told mid-run."""
        return await _host.link().request("chat_steers", session=self._id)

    async def context(self):
        """The conversation's size at its latest model call: {"prompt": tokens sent, "cached": the part the provider
        served from cache}; zeros before the first turn.  For deciding whether to keep talking (a cached prefix is
        cheap to extend) or start a fresh agent (a long one is slow and costly to re-send)."""
        if self._last_turn is not None:
            await asyncio.wait([self._last_turn])
        return await _host.link().request("chat_size", session=self._id)


async def race(*attempts, accept=None):
    """Try several things at once; return the first result that is good enough and cancel the rest.

        proof = await race(prove(lemma, "by induction"), prove(lemma, "by contradiction"),
                           accept=lambda proof: proof.complete)

    Each attempt is an awaitable: a `run(...)`, or a call to one of your own async functions.
    `accept` decides whether a result is good enough (any result that isn't None, if left out).
    Returns None when every attempt finished and none was accepted.
    """
    link = _host.link()
    position = here()
    race_id = position.next()
    kind = f"race:{len(attempts)}"

    async def judged(attempt):
        result = await attempt
        if accept is None:
            return result, result is not None
        verdict = accept(result)
        return result, bool(await verdict if inspect.isawaitable(verdict) else verdict)

    def begin(index):
        return start(judged(attempts[index]), Position(f"{race_id}.{index}/"))

    def report_failure(index, error):
        link.send("log", message=f"race: attempt {index + 1} failed: {error}")

    # A resumed run already knows who won: run only that attempt again.
    remaining = list(range(len(attempts)))
    winner = await link.request("race_get", id=race_id, key=kind, scope=position.path)
    if winner is not None and winner < len(attempts):
        remaining.remove(winner)
        try:
            result, accepted = await begin(winner)
        except Exception as error:  # noqa: BLE001
            report_failure(winner, error)
            accepted = False
        if accepted:
            for index in remaining:
                _discard(attempts[index])
            await _finish_race(link, race_id, kind, winner)
            return result

    running = {begin(index): index for index in remaining}
    unfinished = set(running)
    winner, result = None, None
    try:
        while unfinished and winner is None:
            finished, unfinished = await asyncio.wait(unfinished, return_when=asyncio.FIRST_COMPLETED)
            for task in sorted(finished, key=running.get):
                if task.cancelled():
                    continue
                if task.exception() is not None:
                    report_failure(running[task], task.exception())
                elif task.result()[1] and winner is None:
                    winner, result = running[task], task.result()[0]
    finally:
        for task in unfinished:
            task.cancel()
        if unfinished:
            await asyncio.wait(unfinished)
    await _finish_race(link, race_id, kind, winner)
    return result if winner is not None else None


def checkpoint(function):
    """Remember what this function returns, so a resumed run doesn't do the work again.

        @checkpoint
        async def run_tests(directory):
            ...
            return passed, output

        passed, output = await run_tests(directory)

    The first time a call is reached its result is saved next to the agents' answers. When an
    interrupted run is resumed and reaches the same call, the saved result comes back and the
    function is not run. Use it for work of your own that is slow, or that would not give the
    same result twice: a test suite, a build, a download.

    Each call is remembered by where it happens in the program, not by its arguments: calling
    the function again later runs it again and saves that result separately.

    The function may be async or not; either way the call is awaited. Its result must be plain
    data (numbers, text, lists, dicts), and a tuple comes back as a list.
    """
    @functools.wraps(function)
    async def remembered(*args, **kwargs):
        link = _host.link()
        position = here()
        call_id = position.next()
        called_with = json.dumps([function.__qualname__, args, kwargs], default=str, sort_keys=True)
        kind = "checkpoint:" + hashlib.sha256(called_with.encode()).hexdigest()[:16]

        saved = await link.request("checkpoint_get", id=call_id, key=kind, scope=position.path, name=function.__name__)
        if saved["found"]:
            return saved["value"]

        async def call():
            result = function(*args, **kwargs)
            return await result if inspect.isawaitable(result) else result

        # Below its own position, so whatever the function does can't shift the numbering of the calls after it.
        result = await start(call(), Position(call_id + "/"))
        result = json.loads(json.dumps(result, default=_shapes.plain))
        await link.request("checkpoint_set", id=call_id, key=kind, value=result)
        return result

    return remembered


async def _finish_race(link, race_id, kind, winner):
    # Wait until the cancelled agents have really stopped, so nothing is still writing when the program moves on.
    await link.request("quiet")
    if winner is not None:
        await link.request("race_set", id=race_id, key=kind, winner=winner)


def _discard(attempt):
    """Drop an attempt that will not be needed."""
    if inspect.iscoroutine(attempt):
        attempt.close()
    elif hasattr(attempt, "cancel"):
        attempt.cancel()


def _paths(write):
    """Write roots as absolute path strings (None: no limit beyond the run's sandbox)."""
    if write is None:
        return None
    import os
    return [os.path.abspath(os.fspath(p)) for p in ([write] if isinstance(write, (str, os.PathLike)) else write)]


def _spec(task, agent, returns, **options):
    spec = {name: value for name, value in options.items() if value is not None}
    spec.update(agent=agent, task=str(task))
    if returns is not None:
        spec["returns"] = _shapes.schema(returns) if _shapes.is_shape(returns) else returns
    return spec


def _answer(spec, call_id, position, returns, conversation=None):
    extra = {"session": conversation} if conversation else {}
    reply = _host.link().request("run", id=call_id, scope=position.path, spec=spec, **extra)
    if not _shapes.is_shape(returns):
        return reply

    async def shaped():
        return _shapes.build(returns, await reply)

    return start(shaped(), position)
