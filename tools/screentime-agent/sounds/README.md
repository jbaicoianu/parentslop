# Bird calls for the screen time alerts

From a sweet song at login to a screaming scrub jay well past the end. Real recordings from iNaturalist,
all dedicated to the public domain (CC0) by the people who made them. Cut, filtered and levelled for this use.

| File | Alert | Bird | Recording |
|---|---|---|---|
| `bonus.ogg` | login, extra time | Song sparrow, song | https://www.inaturalist.org/observations/368775307 |
| `info.ogg` | more than 15 minutes left | American robin, song | https://www.inaturalist.org/observations/358314364 |
| `soon.ogg` | 15 minutes or less | California quail, "chi-ca-go" | https://www.inaturalist.org/observations/202728558 |
| `urgent.ogg` | 5 minutes or less | Red-winged blackbird, "conk-la-ree" | https://www.inaturalist.org/observations/269766477 |
| `final.ogg` | the last minute | Red-winged blackbird, warning call | https://www.inaturalist.org/observations/219981046 |
| `over1.ogg` | time's up | Blue jay | https://www.inaturalist.org/observations/274274442 |
| `over2.ogg` | second reminder | Steller's jay | https://www.inaturalist.org/observations/105556638 |
| `over3.ogg` | later reminders | California scrub jay, screams | https://www.inaturalist.org/observations/102358922 |

The agent carries its own copy, because updates only replace that one file. After changing a clip here
(Ogg Vorbis, mono, under 6 seconds, soft start), run `python3 sounds/embed.py`, then `release.sh`.
