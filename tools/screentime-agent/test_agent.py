#!/usr/bin/env python3
"""Tests for the screen time agent: python3 tools/screentime-agent/test_agent.py

Drives Agent with a fake clock, a fake logind/desktop (FakeSystem) and a fake ParentSlop server (FakeApi)
that keeps per-computer running totals the way the real one does.
"""

import base64
import importlib.machinery
import importlib.util
import json
import os
import struct
import subprocess
import tempfile
import types
import unittest
from unittest import mock
import urllib.error
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
loader = importlib.machinery.SourceFileLoader("pst", os.path.join(HERE, "parentslop-screentime"))
spec = importlib.util.spec_from_loader("pst", loader)
pst = importlib.util.module_from_spec(spec)
loader.exec_module(pst)


class Clock:
    def __init__(self):
        self.t = 1_700_000_000.0
        self.date = "2026-11-18"  # a Wednesday

    def __call__(self):
        return self.t


def sess(login, sid="2", active=True, locked=False, idle=False, cls="user", state="active"):
    yn = lambda b: "yes" if b else "no"
    return pst.Session({"Id": sid, "Name": login, "User": "1001", "Active": yn(active), "LockedHint": yn(locked),
                        "IdleHint": yn(idle), "Class": cls, "Type": "wayland", "Remote": "no", "State": state})


class FakeSystem:
    def __init__(self, group=("en", "sam")):
        self.group = set(group)
        self.current = []
        self.notes = []       # (login, title without its emoji, body, replace_id)
        self.looks = []       # (level, kind, minutes) of each note
        self.sounds = []      # levels played
        self.cue = None       # what the last sound waits for
        self.has_cards = False
        self.cards = []       # (login, card, kind) shown as cards
        self.card_up = {}     # login -> the card on screen
        self.enabled = []
        self.closed = []      # (login, id, when)
        self.on_screen = {}   # id -> login: banners currently showing
        self.terminated = []
        self.clock = None
        self._id = 0

    def sessions(self):
        return list(self.current)

    def group_members(self, name):
        return set(self.group)

    def notify(self, login, title, body, replace_id=None, level="info", kind="timer", minutes=0):
        emoji, title = title.split(" ", 1)
        assert emoji == pst.LEVELS[level][0]
        self.notes.append((login, title, body, replace_id))
        self.looks.append((level, kind, minutes))
        # Like GNOME: replacing a notification that's gone makes a new one.
        if replace_id and replace_id in self.on_screen:
            return replace_id
        self._id += 1
        self.on_screen[self._id] = login
        return self._id

    def play(self, login, level, cue=None):
        self.sounds.append(level)
        self.cue = cue

    def enable_cards(self, login):
        self.enabled.append(login)
        return True

    def show_card(self, login, card, kind="timer", level=None):
        if self.has_cards:
            self.early = bool(self.cue and self.cue.is_set())
            self.cards.append((login, card, kind))
            self.card_up[login] = card
        return self.has_cards

    def hide_card(self, login):
        self.card_up.pop(login, None)

    def fix_volumes(self, login):
        pass

    def close(self, login, nid):
        self.closed.append((login, nid, self.clock() if self.clock else None))
        self.on_screen.pop(nid, None)

    def terminate(self, login):
        self.terminated.append(login)
        self.current = [s for s in self.current if s.login != login]


class FakeApi:
    """The server: allowance per login, bonus, and max() of each computer's running total."""

    def __init__(self, clock):
        self.clock = clock
        self.people = {"en": {"weekday": 60, "weekend": 90, "warn": [15, 5, 1], "grace": 2, "mode": "logout"}}
        self.bonus = {}
        self.usage = {}  # (login, date) -> seconds (this computer)
        self.other = {}  # (login, date) -> seconds on other computers
        self.down = False
        self.reports = []

    def report(self, body):
        if self.down:
            raise urllib.error.URLError("network is unreachable")
        self.reports.append(body)
        date = body["date"]
        members = []
        for login, p in self.people.items():
            key = (login, date)
            self.usage[key] = max(self.usage.get(key, 0), body["usage"].get(login, 0))
            allowance = (p["weekday"]) * 60
            used = self.usage[key] + self.other.get(key, 0)
            members.append({"login": login, "name": login.title(), "remainingSeconds": allowance + self.bonus.get(key, 0) - used,
                            "deviceSeconds": self.usage[key], "weekdayMinutes": p["weekday"], "weekendMinutes": p["weekend"],
                            "warnMinutes": p["warn"], "graceMinutes": p["grace"], "mode": p.get("mode"),
                            "upcoming": p.get("upcoming"), "turn": p["turn"](self, key) if p.get("turn") else None})
        return {"date": date, "members": members}


class AgentTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.state_path = os.path.join(self.dir.name, "state.json")
        self.clock = Clock()
        self.sys = FakeSystem()
        self.sys.clock = self.clock
        self.api = FakeApi(self.clock)
        conf = dict(pst.DEFAULT_CONF, token="x", tick=5, report_every=60)
        self.agent = pst.Agent(conf, self.sys, self.api, clock=self.clock, today=lambda: self.clock.date, state_path=self.state_path)

    def tearDown(self):
        self.dir.cleanup()

    def run_for(self, seconds, step=5):
        end = self.clock.t + seconds
        while self.clock.t < end:
            self.clock.t += step
            self.agent.tick()

    def pam(self, user):
        return pst.pam_check(self.state_path, env={"PAM_USER": user, "PAM_TYPE": "account"}, today=self.clock.date)

    def titles(self):
        return [n[1] for n in self.sys.notes if not n[1].startswith("Hi ")]  # without the hello at login

    def card_titles(self):
        return [c["title"] for _, c, _ in self.sys.cards]

    # --- counting ---

    def test_counts_only_unlocked_active_non_idle_sessions(self):
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(600)
        self.assertAlmostEqual(self.agent.state["used"]["en"], 600, delta=5)
        for s in (sess("en", locked=True), sess("en", idle=True), sess("en", active=False, state="online")):
            before = self.agent.state["used"]["en"]
            self.sys.current = [s]
            self.run_for(300)
            self.assertAlmostEqual(self.agent.state["used"]["en"], before, delta=5, msg=repr(s))

    def test_idle_counts_when_configured(self):
        self.agent.conf["count_idle"] = True
        self.agent.tick()
        self.sys.current = [sess("en", idle=True)]
        self.run_for(300)
        self.assertGreater(self.agent.state["used"]["en"], 290)

    def test_two_sessions_count_once_and_gaps_are_capped(self):
        self.agent.tick()
        self.sys.current = [sess("en", "2"), sess("en", "7")]
        self.run_for(100)
        self.assertAlmostEqual(self.agent.state["used"]["en"], 100, delta=5)
        self.clock.t += 3600  # suspended for an hour
        self.agent.tick()
        self.assertLess(self.agent.state["used"]["en"], 125)

    def test_reports_running_totals_and_who_is_on(self):
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(130)
        last = self.api.reports[-1]
        self.assertEqual(last["active"], ["en"])
        self.assertGreater(last["usage"]["en"], 50)
        self.assertEqual(self.agent.state["states"]["en"], "ok")

    # --- warnings, grace, logout ---

    def test_warnings_grace_and_logout(self):
        self.api.people["en"]["weekday"] = 20
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(6 * 60)  # 14 minutes left: crossed 15
        self.assertEqual(self.titles(), ["15 minutes left"])
        self.run_for(10 * 60)  # 4 left: crossed 5
        self.assertEqual(self.titles()[-1], "5 minutes left!")
        self.run_for(3 * 60 + 30)  # under a minute
        self.assertEqual(self.titles(), ["15 minutes left", "5 minutes left!", "Last minute!"], "one warning per threshold")
        self.assertEqual(self.sys.sounds, ["bonus", "soon", "urgent", "final"], "hello, then the warnings")
        self.assertEqual(self.agent.state["states"]["en"], "warning")
        self.assertEqual(self.pam("en"), 0)

        self.run_for(60)  # out of time: grace starts
        self.assertEqual(self.titles()[-1], "Screen time is up!")
        self.assertTrue(any("logged out in 2 minutes" in n[2] for n in self.sys.notes))
        self.assertEqual(self.agent.state["states"]["en"], "grace")
        self.assertEqual(self.sys.terminated, [])
        self.assertEqual(self.pam("en"), 1, "can't start a second session during grace")
        self.run_for(60)
        self.assertRegex(self.sys.notes[-1][2], r"Logging out in [01]:\d\d")
        self.run_for(20)
        self.assertEqual(self.sys.on_screen, {}, "countdown banners are taken down again")
        self.run_for(55)
        self.assertEqual(self.sys.terminated, ["en"])
        self.assertEqual(self.agent.state["states"]["en"], "blocked")
        self.assertEqual(self.pam("en"), 1)
        self.assertEqual(self.pam("sam"), 0, "others unaffected")
        self.assertEqual(self.pam("bai"), 0)

    def test_relogin_after_logout_gets_short_notice(self):
        self.api.people["en"]["weekday"] = 1
        self.api.people["en"]["grace"] = 0
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(70)
        self.assertEqual(self.sys.terminated, ["en"])
        self.sys.current = [sess("en", "9")]  # back in some other way
        self.run_for(10)
        self.assertEqual(self.titles()[-1], "No screen time left")
        self.assertEqual(self.sys.terminated, ["en"])
        self.run_for(30)
        self.assertEqual(self.sys.terminated, ["en", "en"])

    def test_parent_adds_time_during_grace(self):
        self.api.people["en"]["weekday"] = 10
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(10 * 60 + 10)
        self.assertEqual(self.agent.state["states"]["en"], "grace")
        self.api.bonus[("en", self.clock.date)] = 30 * 60
        self.run_for(65)  # next report picks it up
        self.assertEqual(self.titles()[-1], "More screen time!")
        self.assertEqual(self.agent.state["states"]["en"], "ok")
        self.assertEqual(self.pam("en"), 0)
        self.run_for(120)
        self.assertEqual(self.sys.terminated, [])
        # Warnings re-arm: running low again warns again.
        self.run_for(16 * 60)
        self.assertEqual(self.titles()[-1], "15 minutes left")

    def test_logs_in_with_little_time_left_gets_one_urgent_warning(self):
        self.api.people["en"]["weekday"] = 3
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.agent.tick()
        self.assertEqual(self.titles(), ["3 minutes left!"])

    def test_other_computers_time_counts(self):
        self.api.other[("en", self.clock.date)] = 59 * 60
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(90)
        self.assertEqual(self.agent.state["states"]["en"], "grace")

    def test_blocked_when_out_of_time_while_logged_out(self):
        self.api.other[("en", self.clock.date)] = 61 * 60
        self.agent.tick()
        self.assertEqual(self.agent.state["states"]["en"], "blocked")
        self.assertEqual(self.pam("en"), 1)
        self.assertEqual(self.sys.notes, [])

    def test_banners_close_by_themselves(self):
        """No banner is left on screen over a game: each one is closed after banner_seconds (longer if urgent)."""
        self.api.people["en"]["weekday"] = 16
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(50)
        self.sys.notes.clear(), self.sys.closed.clear()  # the hello at login
        self.run_for(20)  # 15 min left: first warning
        self.assertEqual(len(self.sys.notes), 1)
        shown_at = self.clock.t
        self.run_for(15)
        self.assertEqual(len(self.sys.closed), 1)
        login, nid, when = self.sys.closed[0]
        self.assertEqual(login, "en")
        self.assertLessEqual(when - shown_at, 10 + 5, "closed within a tick of banner_seconds")
        self.assertEqual(self.sys.on_screen, {})
        # Run through warnings, grace and logout: nothing stays up.
        self.run_for(18 * 60)
        self.assertEqual(self.sys.terminated, ["en"])
        self.assertEqual(self.sys.on_screen, {})
        self.assertGreaterEqual(len(self.sys.closed), len(self.sys.notes) - 1)

    def test_countdown_reappears_while_in_grace(self):
        self.api.people["en"]["weekday"] = 1
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(65)
        self.assertEqual(self.agent.state["states"]["en"], "grace")
        n = len([t for t in self.titles() if t == "Screen time is up!"])
        self.run_for(61)
        self.assertGreaterEqual(len([t for t in self.titles() if t == "Screen time is up!"]), n + 2, "a fresh banner every 30 s")

    def test_banners_can_be_left_up(self):
        self.agent.conf["banner_seconds"] = 0
        self.api.people["en"]["weekday"] = 3
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(30)
        self.assertEqual(self.sys.closed, [])
        self.assertEqual(len(self.sys.on_screen), 1)

    # --- walked away without logging out ---

    def test_logged_out_after_being_away(self):
        self.api.people["en"].update(weekday=240, mode="nag")
        for gone in (dict(locked=True), dict(active=False), dict(idle=True), dict(active=False, locked=True, idle=True)):
            with self.subTest(gone):
                self.sys.terminated.clear()
                self.sys.current = [sess("en")]
                self.run_for(60)
                self.sys.notes.clear()
                self.sys.current = [sess("en", **gone)]
                self.run_for(29 * 60)
                self.assertEqual(self.sys.terminated, [])
                self.assertEqual(self.titles(), ["Are you still there?"] if gone == dict(idle=True) else [],
                                 "a warning only if they could see it")
                self.run_for(70)
                self.assertEqual(self.sys.terminated, ["en"], "once")

    def test_coming_back_starts_the_away_time_over(self):
        self.api.people["en"].update(weekday=240, mode="nag")
        self.agent.tick()
        for _ in range(3):
            self.sys.current = [sess("en", locked=True)]
            self.run_for(29 * 60)
            self.sys.current = [sess("en")]
            self.run_for(10)
        self.run_for(40 * 60)
        self.assertEqual(self.sys.terminated, [], "nor while they're using it")

    def test_away_time_leaves_out_sleep_other_accounts_and_can_be_off(self):
        self.api.people["en"].update(weekday=240, mode="nag")
        self.sys.current = [sess("en", locked=True), sess("bai", sid="9", locked=True)]
        self.run_for(60)
        self.clock.t += 5 * 3600  # the computer slept
        self.run_for(60)
        self.assertEqual(self.sys.terminated, [])
        self.run_for(40 * 60)
        self.assertEqual(self.sys.terminated, ["en"], "only managed kids")
        self.sys.terminated.clear()
        self.agent.conf["away_logout"] = 0
        self.run_for(60 * 60)
        self.assertEqual(self.sys.terminated, [])

    # --- nag mode ---

    def test_nag_mode_reminds_but_never_logs_out_or_blocks(self):
        self.api.people["en"].update(weekday=10, mode="nag")
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(41 * 60)
        self.assertEqual(self.sys.terminated, [])
        self.assertEqual(self.pam("en"), 0)
        self.assertEqual(self.agent.state["states"]["en"], "over")
        over = lambda: sum(level.startswith("over") for level, _, _ in self.sys.looks)
        n = over()
        self.assertIn(n, (12, 13), "two reminders 5 minutes apart, then one every 2 minutes, for 31 minutes")
        self.sys.current = [sess("en", idle=True)]
        self.run_for(20 * 60)
        self.assertEqual(over(), n, "no nagging an empty chair")

    def test_alerts_get_more_urgent_past_zero_and_start_over_with_new_time(self):
        self.api.people["en"].update(weekday=46, warn=[45, 30, 15, 5, 1], mode="nag")
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(46 * 60 + 16 * 60)
        self.assertEqual(self.sys.sounds, ["bonus", "info", "info", "soon", "urgent", "final", "over1", "over2", "over3", "over3", "over3", "over3"])
        self.assertEqual([m for _, kind, m in self.sys.looks if kind == "timer"], [45, 30, 15, 5, 1])
        self.api.bonus[("en", self.clock.date)] = 18 * 60
        self.run_for(65)
        self.assertIn("bonus", self.sys.sounds[1:])
        self.run_for(5 * 60)
        self.assertEqual(self.sys.sounds[-1], "over1", "the next time they run out starts gently again")

    def test_sounds_can_be_turned_off(self):
        self.agent.conf["sounds"] = False
        self.api.people["en"].update(weekday=10, mode="nag")
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(12 * 60)
        self.assertEqual(self.sys.sounds, [])
        self.assertTrue(self.sys.notes)

    # --- cards ---

    def test_the_sound_waits_for_the_card(self):
        for self.sys.has_cards in (True, False):
            self.agent._notify("en", "minutes left", "", "info", minutes=5)
            self.assertFalse(self.sys.early, "not before the card says so")
            self.assertTrue(self.sys.cue.is_set(), "but always in the end")

    def test_cards_replace_notifications(self):
        self.sys.has_cards = True
        self.api.people["en"].update(weekday=240, mode="nag", turn=self.turn(full=20 * 60))
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(26 * 60)
        self.assertEqual(self.sys.notes, [])
        self.assertEqual(self.sys.enabled, ["en"])
        self.assertEqual(self.card_titles(), ["Hi En! You have 20 minutes", "minutes left", "minutes left!", "Last minute!",
                                              "Time for a break!", "Break time"])
        cards = [c for _, c, _ in self.sys.cards]
        self.assertAlmostEqual(cards[1]["battery"], 0.75, delta=0.01)
        self.assertEqual(cards[1]["number"], "15")
        self.assertAlmostEqual(cards[3]["countdown"], 60, delta=5)
        self.assertEqual([bool(c.get("logout")) for c in cards], [False] * 4 + [True] * 2)

    def test_countdown_card_goes_when_paused_or_given_time(self):
        self.sys.has_cards = True
        self.api.people["en"].update(weekday=2, mode="nag")
        for change in ("lock", "bonus"):
            self.agent.tick()
            self.sys.current = [sess("en")]
            self.run_for(80)
            self.assertIn("countdown", self.sys.card_up["en"])
            if change == "lock":
                self.sys.current = [sess("en", locked=True)]
                self.run_for(5)
                self.assertEqual(self.sys.card_up, {})
                self.api.bonus[("en", self.clock.date)] = 80
                self.run_for(120)
            else:
                self.api.bonus[("en", self.clock.date)] = 3600
                self.run_for(65)
                self.assertNotIn("countdown", self.sys.card_up.get("en", {}))

    def test_hello_at_login_and_after_a_break(self):
        self.sys.has_cards = True
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.agent.tick()
        self.assertEqual(self.sys.cards, [], "waits for the desktop")
        self.run_for(15)
        self.assertEqual(self.card_titles(), ["Hi En! You have 1 hour"])
        self.sys.current = [sess("en", locked=True)]
        self.run_for(60)
        self.sys.current = [sess("en")]
        self.run_for(60)
        self.assertEqual(len(self.sys.cards), 1, "not after a minute away")
        self.sys.current = [sess("en", locked=True)]
        self.run_for(11 * 60)
        self.sys.current = [sess("en")]
        self.run_for(15)
        self.assertEqual(self.card_titles()[-1], "Hi En! You have 59 minutes")
        self.sys.current = []
        self.run_for(10)
        self.sys.current = [sess("en", "9")]
        self.run_for(15)
        self.assertEqual(len(self.sys.cards), 3, "a new login")

    def test_hello_mentions_the_turn_and_the_day(self):
        self.api.people["en"].update(weekday=240, turn=self.turn(full=3600))
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(40)  # no cards here: falls back to a notification
        self.assertEqual([(n[1], n[2]) for n in self.sys.notes],
                         [("Hi En! You have 59 minutes", "in this turn, and 3 hours 59 minutes left today.")])

    def test_no_hello_when_the_agent_restarts(self):
        self.sys.current = [sess("en")]
        self.run_for(60)
        self.assertEqual(self.sys.notes, [])

    def test_no_hello_when_out_of_time(self):
        self.api.people["en"].update(weekday=0, mode="nag")
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(40)
        self.assertEqual(self.titles(), ["All done for the day!"])
        self.assertEqual(len(self.sys.notes), 1)

    def test_unknown_mode_is_nag(self):
        self.api.people["en"].update(weekday=1, mode=None)
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(20 * 60)
        self.assertEqual(self.sys.terminated, [])

    def test_switching_to_nag_during_grace_cancels_the_logout(self):
        self.api.people["en"].update(weekday=1, grace=5)
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(90)
        self.assertEqual(self.agent.state["states"]["en"], "grace")
        self.api.people["en"]["mode"] = "nag"
        self.run_for(15 * 60)
        self.assertEqual(self.sys.terminated, [])
        self.assertEqual(self.pam("en"), 0)

    # --- turns ---

    def turn(self, full=600, up_next="Sam", ready_in=1800):
        """A turn that drains with use and goes on a break at zero."""
        def make(api, key):
            left = max(0, full - api.usage[key])
            at = pst.datetime.datetime.fromtimestamp(self.clock.t + ready_in, pst.datetime.timezone.utc)
            return {"remainingSeconds": left, "fullSeconds": full, "onBreak": left == 0,
                    "fullAt": at.isoformat().replace("+00:00", "Z"), "upNext": up_next}
        return make

    def test_turn_runs_out_before_the_day(self):
        self.api.people["en"].update(weekday=240, mode="nag", turn=self.turn())
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(6 * 60)
        self.assertEqual(self.titles()[-1], "5 minutes left!")
        self.run_for(5 * 60)
        self.assertEqual(self.titles()[-1], "Time for a break!")
        self.assertFalse([n for n in self.sys.notes if "Sam" in n[1] + n[2]], "never point at a sibling")
        self.assertEqual(self.agent.state["states"]["en"], "over")
        # Recharged: the server hands out a full turn again.
        self.api.people["en"]["turn"] = self.turn(full=3600)
        self.run_for(65)
        self.assertEqual(self.titles()[-1], "More screen time!")
        self.assertEqual(self.sys.terminated, [])

    def test_break_blocks_in_logout_mode_with_its_own_message(self):
        self.api.people["en"].update(weekday=240, turn=self.turn(full=60))
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(70 + 125)
        self.assertEqual(self.sys.terminated, ["en"])
        self.assertEqual(self.pam("en"), 1)
        self.assertIn("break isn't over", self.agent.state["message"]["en"])
        self.api.people["en"]["turn"] = self.turn(full=3600)
        self.run_for(65)
        self.assertEqual(self.pam("en"), 0, "back in once recharged")

    def test_break_ends_offline_and_long_offline_ignores_turns(self):
        self.api.people["en"].update(weekday=240, mode="nag", turn=self.turn(full=60, ready_in=300))
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(130)
        self.assertEqual(self.agent.remaining("en"), 0)
        self.sys.current = []
        self.run_for(5)
        self.api.down = True
        self.run_for(310)
        self.assertGreater(self.agent.remaining("en"), 0, "recharged at the announced time")
        self.sys.current = [sess("en")]
        self.run_for(10 * 60)
        self.assertGreater(self.agent.remaining("en"), 3600, "only the day counts after 10 minutes offline")

    def test_offline_next_day_uses_announced_allowance(self):
        self.api.people["en"]["upcoming"] = {"2026-11-19": 7200}
        self.agent.tick()
        self.api.down = True
        self.clock.date = "2026-11-19"
        self.agent.tick()
        self.assertEqual(self.agent.remaining("en"), 7200)

    # --- safety ---

    def test_never_touches_accounts_outside_the_group(self):
        self.sys.group = {"sam"}
        self.api.people["en"]["weekday"] = 0
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(600)
        self.assertEqual(self.sys.terminated, [])
        self.assertEqual(self.pam("en"), 0)
        self.assertNotIn("en", self.agent.state["used"])

    def test_turned_off_on_server_releases_the_block(self):
        self.api.people["en"]["weekday"] = 0
        self.agent.tick()
        self.assertEqual(self.pam("en"), 1)
        del self.api.people["en"]
        self.run_for(65)
        self.assertEqual(self.pam("en"), 0)

    def test_pam_check_fails_open_on_garbage(self):
        with open(self.state_path, "w") as f:
            f.write("{not json")
        self.assertEqual(self.pam("en"), 0)
        self.assertEqual(pst.pam_check(os.path.join(self.dir.name, "missing.json"), env={"PAM_USER": "en"}), 0)
        self.assertEqual(pst.pam_check(self.state_path, env={"PAM_USER": "en", "PAM_TYPE": "session"}), 0)

    # --- offline ---

    def test_offline_keeps_counting_and_enforcing_then_catches_up(self):
        self.api.people["en"]["weekday"] = 10
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(120)
        self.api.down = True
        self.run_for(8 * 60 + 10)
        self.assertEqual(self.agent.state["states"]["en"], "grace")
        self.run_for(125)
        self.assertEqual(self.sys.terminated, ["en"])
        self.api.down = False
        self.run_for(65)
        self.assertGreaterEqual(self.api.usage[("en", self.clock.date)], 600, "server caught up with offline time")

    def test_offline_next_day_uses_plain_allowance(self):
        self.agent.tick()
        self.api.down = True
        self.clock.date = "2026-11-21"  # Saturday
        self.clock.t += 86400
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.agent.tick()
        self.assertEqual(self.agent.state["used"], {})
        self.assertAlmostEqual(self.agent.remaining("en"), 90 * 60, delta=10)

    def test_offline_open_policy_stops_enforcing(self):
        self.agent.conf["offline"] = "open"
        self.api.people["en"]["weekday"] = 0
        self.agent.tick()
        self.assertEqual(self.pam("en"), 1)
        self.api.down = True
        self.run_for(16 * 60, step=60)
        self.assertEqual(self.pam("en"), 0)

    def test_state_survives_restart_and_server_knows_more(self):
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(300)
        os.remove(self.state_path)
        agent2 = pst.Agent(self.agent.conf, self.sys, self.api, clock=self.clock, today=lambda: self.clock.date, state_path=self.state_path)
        agent2.tick()
        self.assertGreaterEqual(agent2.state["used"]["en"], 240, "picked up this computer's total from the server (as of its last report)")

    def test_new_day_resets(self):
        self.api.people["en"]["weekday"] = 1
        self.api.people["en"]["grace"] = 0
        self.agent.tick()
        self.sys.current = [sess("en")]
        self.run_for(70)
        self.assertEqual(self.pam("en"), 1)
        self.clock.date = "2026-11-19"
        self.run_for(5)
        self.assertEqual(self.pam("en"), 0)
        self.assertLess(self.agent.state["used"].get("en", 0), 10)


class UpdateTest(unittest.TestCase):
    """Real ssh-keygen signatures with a throwaway key; a small script stands in for the new agent."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = self.tmp.name
        self.key = self.make_key("key")
        with open(self.key + ".pub") as f:
            pub = " ".join(f.read().split()[:2])
        self.signers = os.path.join(d, "signers")
        with open(self.signers, "w") as f:
            f.write(f'parentslop-release namespaces="parentslop-screentime" {pub}\n')
        self.path = os.path.join(d, "agent")
        with open(self.path, "w") as f:
            f.write("old")
        self.clock = Clock()
        self.files = {}
        self.updater = pst.Updater({"auto_update": True, "server": "x"}, path=self.path, signers=self.signers, version="5",
                                   clock=self.clock, fetch=lambda name: self.files[name])

    def tearDown(self):
        self.tmp.cleanup()

    def make_key(self, name):
        p = os.path.join(self.tmp.name, name)
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", p], check=True)
        return p

    def publish(self, version=6, key=None, namespace="parentslop-screentime", body="import sys\nsys.exit(0)\n"):
        code = f'VERSION = "{version}"\n{body}'.encode()
        sig = subprocess.run(["ssh-keygen", "-q", "-Y", "sign", "-f", key or self.key, "-n", namespace],
                             input=code, capture_output=True, check=True).stdout
        self.files = {"parentslop-screentime": code, "parentslop-screentime.sig": sig}

    def content(self):
        with open(self.path) as f:
            return f.read()

    def assert_refused(self, why, available=6):
        self.assertFalse(self.updater.run(available))
        self.assertIn(why, self.updater.error)
        self.assertEqual(self.content(), "old")
        self.assertEqual([f for f in os.listdir(self.tmp.name) if ".new" in f], [], "nothing left behind")

    def test_installs_a_signed_newer_version(self):
        self.publish()
        self.assertTrue(self.updater.run(6))
        self.assertIn('VERSION = "6"', self.content())
        self.assertTrue(os.access(self.path, os.X_OK))
        with open(self.path + ".prev") as f:
            self.assertEqual(f.read(), "old")

    def test_refuses_tampered_or_wrongly_signed_files(self):
        self.publish()
        self.files["parentslop-screentime"] += b"# extra\n"
        self.assert_refused("signature")
        for kw in ({"key": self.make_key("other")}, {"namespace": "file"}):
            self.updater.retry_at = 0
            self.publish(**kw)
            self.assert_refused("signature")

    def test_refuses_an_old_signed_version_offered_as_new(self):
        self.publish(version=5)
        self.assert_refused("not newer", available=99)

    def test_refuses_a_version_that_does_not_run(self):
        self.publish(body="import nonexistent_module\n")
        self.assert_refused("doesn't run here")

    def test_leaves_things_alone_and_retries_hourly(self):
        for available in (None, 5, "6"):
            self.assertFalse(self.updater.run(available))
        self.assert_refused("parentslop-screentime")  # download fails
        self.publish()
        self.assertFalse(self.updater.run(6), "waits before trying again")
        self.clock.t += 3601
        self.assertTrue(self.updater.run(6))
        self.assertEqual(self.updater.error, "")

    def test_can_be_turned_off(self):
        self.publish()
        self.updater.conf["auto_update"] = False
        self.assertFalse(self.updater.run(6))

    def test_the_shipped_agent_is_signed(self):
        r = subprocess.run([os.path.join(HERE, "release.sh"), "--check"], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)


class MediaTest(unittest.TestCase):
    def test_every_level_has_its_bird(self):
        with tempfile.TemporaryDirectory() as d:
            media = pst.Media(os.path.join(d, "media"))
            os.mkdir(media.path)
            open(os.path.join(media.path, "info.wav"), "w").close()
            media.make_sounds()
            for level in pst.LEVELS:
                self.assertEqual(os.stat(media.sound(level)).st_mode & 0o777, 0o644, "the kids can read it")
                with open(media.sound(level), "rb") as f, open(os.path.join(HERE, "sounds", f"{level}.ogg"), "rb") as src:
                    data = f.read()
                    self.assertEqual(data, src.read(), "run embed.py")
                self.assertTrue(data.startswith(b"OggS"))
                rate = struct.unpack("<I", data[40:44])[0]
                samples = struct.unpack("<q", data[data.rindex(b"OggS") + 6:][:8])[0]
                self.assertLess(samples / rate, 6)
            self.assertFalse(os.path.exists(os.path.join(media.path, "info.wav")), "the old beeps are gone")
            self.assertEqual(len(set(pst.BIRDS.values())), len(pst.LEVELS))

    def test_it_fits_in_an_update(self):
        self.assertLess(os.path.getsize(os.path.join(HERE, "parentslop-screentime")), pst.Updater.MAX_BYTES * 0.75)

    def test_every_level_has_its_character(self):
        with tempfile.TemporaryDirectory() as d:
            media = pst.Media(d)
            self.assertIsNone(media.scene("info"), "a simple card until the pictures are there")
            media.make_birds()
            for level in pst.LEVELS:
                scene = media.scene(level)
                self.assertLess(len(json.dumps(scene)), 20000)
                self.assertEqual(scene["style"], "cutin" if "logout" in pst.CARDS[level] else "slash")
                for part in scene["parts"]:
                    ET.parse(part["file"])
                    self.assertEqual(os.stat(part["file"]).st_mode & 0o777, 0o644, "the kids can read it")
                moves = [p.get("move") for p in scene["parts"]]
                self.assertEqual((moves.count("beak"), moves.count("mouth")), (4, 1))
                data = base64.b64decode(pst.BIRDS[level])
                length = struct.unpack("<q", data[data.rindex(b"OggS") + 6:][:8])[0] / struct.unpack("<I", data[40:44])[0]
                self.assertTrue(all(0 <= a < b <= length for a, b in scene["calls"]), "the beak moves while the sound plays")

    def test_fonts_are_installed_once(self):
        with tempfile.TemporaryDirectory() as d:
            with mock.patch.object(pst.shutil, "which", lambda name: None):
                pst.install_fonts(os.path.join(d, "f"))
                for name in pst.FONTS:
                    path = os.path.join(d, "f", f"{name}.ttf")
                    with open(path, "rb") as f, open(os.path.join(HERE, "fonts", f"{name}.ttf"), "rb") as src:
                        self.assertEqual(f.read(), src.read(), "run embed.py")
                    os.utime(path, (1, 1))
                pst.install_fonts(os.path.join(d, "f"))
                self.assertEqual(os.stat(path).st_mtime, 1, "left alone when it's there already")

    def test_icons_are_valid_svg(self):
        with tempfile.TemporaryDirectory() as d:
            media = pst.Media(d)
            for level in pst.LEVELS:
                for kind, minutes in (("timer", 45), ("timer", 120), ("break", 0), ("clock", 0), ("stop", 0), ("bonus", 0)):
                    ET.parse(media.icon(kind, level, minutes))

    def test_a_missing_media_folder_falls_back(self):
        media = pst.Media("/proc/nope")
        self.assertEqual(media.icon("timer", "info", 5), "alarm-symbolic")
        self.assertIsNone(media.sound("info"))


class DuckTest(unittest.TestCase):
    """Ducker against a pretend sound server."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.streams = {5: ["Game", [60000, 60000]], 6: ["Music", [30000]]}
        self.clock = Clock()

    def tearDown(self):
        self.dir.cleanup()

    def pactl(self, prefix, *args):
        if args[0] == "set-sink-input-volume":
            if int(args[1]) not in self.streams:
                raise OSError("no such stream")
            self.streams[int(args[1])][1] = [int(v) for v in args[2:]]
            return ""
        return json.dumps([{"index": i, "properties": {"application.name": app},
                            "volume": {str(n): {"value": v} for n, v in enumerate(vol)}} for i, (app, vol) in self.streams.items()])

    def ducker(self):
        return pst.Ducker(os.path.join(self.dir.name, "ducked.json"), run=self.pactl, clock=self.clock)

    def test_down_and_back(self):
        d = self.ducker()
        d.duck("en", [])
        self.assertEqual(self.streams[5][1], [30000, 30000])
        d.restore("en", [])
        self.assertEqual((self.streams[5][1], self.streams[6][1]), ([60000, 60000], [30000]))
        self.assertFalse(d.pending("en"))

    def test_a_crash_in_between_is_repaired_and_never_ducked_twice(self):
        self.ducker().duck("en", [])
        self.ducker().duck("en", [])  # a new process; the old one never restored
        self.assertEqual(self.streams[5][1], [30000, 30000])
        self.ducker().restore("en", [])
        self.assertEqual(self.streams[5][1], [60000, 60000])

    def test_a_volume_someone_changed_is_left_alone(self):
        d = self.ducker()
        d.duck("en", [])
        self.streams[5][1] = [10000, 10000]
        d.restore("en", [])
        self.assertEqual(self.streams[5][1], [10000, 10000])

    def test_a_game_that_quit_while_low_is_repaired_when_it_returns(self):
        d = self.ducker()
        d.duck("en", [])
        game = self.streams.pop(5)
        d.restore("en", [])
        self.assertTrue(d.pending("en"))
        self.streams[9] = game
        d.restore("en", [])
        self.assertEqual(self.streams[9][1], [60000, 60000])
        self.assertFalse(d.pending("en"))


class ExtensionTest(unittest.TestCase):
    def enable(self, **settings):
        """Run enable_cards against pretend GNOME settings; returns them and what was changed."""
        current = {"enabled-extensions": "@as []", "disabled-extensions": "@as []", "disable-user-extensions": "false", **settings}
        changed = []

        def run(cmd, **kw):
            _, _, op, _, key, *value = cmd
            if op == "set":
                current[key] = value[0]
                changed.append(key)
            return types.SimpleNamespace(returncode=0, stdout=current[key] + "\n", stderr="")
        system = pst.System()
        system._as_user = lambda login: ["as-kid"]
        with mock.patch.object(pst.subprocess, "run", run):
            self.assertTrue(system.enable_cards("en"))
        return current, changed

    def test_cards_are_turned_on_whatever_the_account_had(self):
        me = pst.EXTENSION_ID
        now, changed = self.enable()
        self.assertEqual((now["enabled-extensions"], changed), (f"['{me}']", ["enabled-extensions"]))
        self.assertEqual(self.enable(**{"enabled-extensions": f"['a@b', '{me}']"})[1], [], "nothing to do")
        now, changed = self.enable(**{"enabled-extensions": f"['{me}']", "disable-user-extensions": "true"})
        self.assertEqual((now["disable-user-extensions"], changed), ("false", ["disable-user-extensions"]))
        now, _ = self.enable(**{"disabled-extensions": f"['a@b', '{me}']"})
        self.assertEqual(now["disabled-extensions"], "['a@b']", "other blocked ones stay blocked")

    def test_installs_readable_files(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertFalse(pst.install_extension(os.path.join(d, "none", "extensions")))
            self.assertTrue(pst.install_extension(os.path.join(d, "extensions")))
            folder = os.path.join(d, "extensions", pst.EXTENSION_ID)
            with open(os.path.join(folder, "metadata.json")) as f:
                self.assertEqual(json.load(f)["uuid"], pst.EXTENSION_ID)
            self.assertEqual(os.stat(os.path.join(folder, "extension.js")).st_mode & 0o777, 0o644)


class ParseTest(unittest.TestCase):
    def test_parses_loginctl(self):
        listing = "    2 1001 en  seat0 tty2 active no -\n  154 1000 bai -     -    active no -\n"
        show = ("Id=154\nUser=1000\nName=bai\nRemote=yes\nType=tty\nClass=user\nActive=yes\nState=active\nIdleHint=no\nLockedHint=no\n\n"
                "Id=2\nUser=1001\nName=en\nRemote=no\nType=wayland\nClass=user\nActive=yes\nState=active\nIdleHint=yes\nLockedHint=yes\n")
        calls = []

        def fake_run(args, **kw):
            calls.append(args)
            return types.SimpleNamespace(stdout=listing if args[1] == "list-sessions" else show, returncode=0)

        orig = subprocess.run
        pst.subprocess.run = fake_run
        try:
            sessions = pst.System().sessions()
        finally:
            pst.subprocess.run = orig
        self.assertEqual(calls[1][3:5], ["2", "154"])
        en = [s for s in sessions if s.login == "en"][0]
        self.assertTrue(en.active and en.locked and en.idle and not en.on_screen())
        bai = [s for s in sessions if s.login == "bai"][0]
        self.assertTrue(bai.on_screen() and bai.remote and bai.uid == 1000)

    def test_durations(self):
        self.assertEqual(pst.fmt_duration(45), "45 seconds")
        self.assertEqual(pst.fmt_duration(299), "5 minutes")
        self.assertEqual(pst.fmt_duration(3900), "1 hour 5 minutes")
        self.assertEqual(pst.fmt_clock(95), "1:35")

    def test_conf(self):
        with tempfile.NamedTemporaryFile("w", delete=False) as f:
            f.write("# comment\nserver = https://example.test/\ntoken = psd_abc.def\ncount_idle = yes\ntick = 3\n")
        try:
            c = pst.load_conf(f.name)
        finally:
            os.remove(f.name)
        self.assertEqual((c["server"], c["token"], c["count_idle"], c["tick"], c["group"]),
                         ("https://example.test", "psd_abc.def", True, 3, "screentime"))


if __name__ == "__main__":
    unittest.main()
