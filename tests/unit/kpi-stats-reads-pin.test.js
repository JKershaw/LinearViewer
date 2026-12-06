// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3689: pins every store read `collectKpiStats` issues (collection, method,
 * filter, pipeline, projection) at a fixed `now`.
 *
 * Run with: node --test tests/unit/kpi-stats-reads-pin.test.js
 *
 * The snapshot below was captured on origin/main BEFORE `summarizeActivity` was
 * extracted and the optional `urlKey` filter was added, so it passes before and
 * after: the public /kpis page keeps reading exactly what it read.
 *
 * LIN-4559 moved two expressions on purpose: `terminalEntry` and `ticketMarkerEntries` now filter the raw entries on
 * the kinds table's `speaksForRun` role (a child agent's words, `agent-text`, are no terminal or ticket marker of the
 * run) before narrowing them to {message, timestamp}. Every other read is byte-identical; the result for every kind
 * that existed before is pinned in tests/unit/lin-4559-existing-kinds-characterization.test.js.
 *
 * LIN-2805 moved one more on purpose: `ticketMarkerEntries`' regex (the shared `TICKET_PREFIX`) takes any provider's
 * identifier (`#55`, `ABC-12`, `LOCAL-1`) where it took only `LIN-\d+`. Every `LIN-<n>` marker still matches.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { collectKpiStats as collectKpiStats__unplumbed } from '../../lib/kpi-stats.js';
import { NO_REQUEST_RECORDS, withDefaults } from '../fixtures/request-usage-loader.js';
// LIN-4201: these tests read snapshot-only lineages, so they pass "no request records" explicitly (plumbing only).
const collectKpiStats = withDefaults(collectKpiStats__unplumbed, 1, { requestSource: NO_REQUEST_RECORDS });


// LIN-4178: no founder lookup: the fetched rows stand in for it (the pre-LIN-4178 behaviour).
const NO_FOUNDERS = async () => [];

const NOW = new Date('2026-06-10T12:00:00.000Z');

const NAMES = [
  'sessions', 'userPreferences', 'workspacePreferences', 'customPrompts', 'localIssues',
  'dispatchQueue', 'dispatchHistory', 'dispatchTokens', 'proxyTokens', 'proxyEvents',
  'agentStatus', 'freeTier', 'reportHistory', 'kpiDailyRollup'
];

// Dates and regexes are not JSON; render them as strings so deepStrictEqual
// compares plain data. `undefined` is kept visible too: JSON would drop a
// `urlKey: undefined`, which is exactly the key the loaders must not add.
const plain = value => JSON.parse(JSON.stringify(value, (_key, v) => {
  if (v === undefined) return '<undefined>';
  return v instanceof RegExp ? `RegExp(${v})` : v;
}));

function recordingCollections({ withAggregate }) {
  const calls = [];
  const collections = {};
  for (const name of NAMES) {
    const col = {
      find: (...args) => {
        calls.push({ collection: name, method: 'find', args: plain(args) });
        return { toArray: async () => [] };
      },
      findOne: async (...args) => {
        calls.push({ collection: name, method: 'findOne', args: plain(args) });
        return null;
      },
      countDocuments: async (...args) => {
        calls.push({ collection: name, method: 'countDocuments', args: plain(args) });
        return 0;
      }
    };
    if (withAggregate) {
      col.aggregate = (...args) => {
        calls.push({ collection: name, method: 'aggregate', args: plain(args) });
        return { toArray: async () => [] };
      };
    }
    collections[name] = col;
  }
  return { collections, calls };
}

async function recordReads(opts) {
  const { collections, calls } = recordingCollections(opts);
  await collectKpiStats(collections, { lineageIdentity: NO_FOUNDERS, now: NOW, milestoneFunnelDeps: {} });
  return calls;
}

test('collectKpiStats read shapes (aggregate path)', async () => {
  const calls = await recordReads({ withAggregate: true });
  assert.deepStrictEqual(calls, AGGREGATE_SNAPSHOT);
});

test('collectKpiStats read shapes (find fallback path)', async () => {
  const calls = await recordReads({ withAggregate: false });
  assert.deepStrictEqual(calls, FIND_SNAPSHOT);
});
const AGGREGATE_SNAPSHOT = [
  {
    collection: 'sessions',
    method: 'find',
    args: [
      {},
      {
        projection: {
          expires: 1
        }
      }
    ]
  },
  {
    collection: 'userPreferences',
    method: 'countDocuments',
    args: [
      {}
    ]
  },
  {
    collection: 'workspacePreferences',
    method: 'find',
    args: [
      {}
    ]
  },
  {
    collection: 'customPrompts',
    method: 'find',
    args: [
      {}
    ]
  },
  {
    collection: 'localIssues',
    method: 'countDocuments',
    args: [
      {
        kind: 'issue'
      }
    ]
  },
  {
    collection: 'localIssues',
    method: 'countDocuments',
    args: [
      {
        kind: 'project'
      }
    ]
  },
  {
    collection: 'dispatchQueue',
    method: 'find',
    args: [
      {}
    ]
  },
  {
    collection: 'dispatchHistory',
    method: 'aggregate',
    args: [
      [
        {
          $match: {
            dispatchedAt: {
              $gte: '2026-05-11T12:00:00.000Z'
            }
          }
        },
        {
          $project: {
            urlKey: 1,
            status: 1,
            dispatchedAt: 1,
            resolvedAt: 1,
            kind: 1,
            stepId: 1,
            followUpTo: 1,
            abort: 1,
            abortTo: 1,
            issueIdentifier: 1,
            // LIN-4623: the step values the step-state rule stores on each row, which a lineage's outcome reads.
            stepState: 1,
            stepRuleVersion: 1,
            stepStatus: 1,
            stepCompletedAt: 1,
            stepBasis: 1,
            stepStatusBasis: 1,
            stepStatus: 1,
            stepCompletedAt: 1,
            stepBasis: 1,
            stepStatusBasis: 1,
            bookkeeping: 1,
            feedbackCount: {
              $cond: [
                {
                  $and: [
                    {
                      $eq: [
                        {
                          $type: '$feedbackDigest'
                        },
                        'object'
                      ]
                    },
                    {
                      $eq: [
                        {
                          $ifNull: [
                            '$feedbackDigest.version',
                            -1
                          ]
                        },
                        {
                          $ifNull: [
                            '$feedbackVersion',
                            0
                          ]
                        }
                      ]
                    }
                  ]
                },
                '$feedbackDigest.count',
                {
                  $size: {
                    $ifNull: [
                      '$feedback',
                      []
                    ]
                  }
                }
              ]
            },
            terminalEntry: {
              $cond: [
                {
                  $and: [
                    {
                      $eq: [
                        {
                          $type: '$feedbackDigest'
                        },
                        'object'
                      ]
                    },
                    {
                      $eq: [
                        {
                          $ifNull: [
                            '$feedbackDigest.version',
                            -1
                          ]
                        },
                        {
                          $ifNull: [
                            '$feedbackVersion',
                            0
                          ]
                        }
                      ]
                    }
                  ]
                },
                '$feedbackDigest.kpiTerminalEntry',
                {
                  $last: {
                    $map: {
                      input: {
                        $filter: {
                          input: {
                            $ifNull: [
                              '$feedback',
                              []
                            ]
                          },
                          as: 'entry',
                          cond: {
                            $and: [
                              {
                                $not: [
                                  {
                                    $in: [
                                      {
                                        $ifNull: [
                                          '$$entry.kind',
                                          null
                                        ]
                                      },
                                      [
                                        'agent-text'
                                      ]
                                    ]
                                  }
                                ]
                              },
                              {
                                $regexMatch: {
                                  input: {
                                    $ifNull: [
                                      '$$entry.message',
                                      ''
                                    ]
                                  },
                                  regex: '^\\s*\\[(done|complete|failed|aborted|skipped)\\]',
                                  options: 'i'
                                }
                              }
                            ]
                          }
                        }
                      },
                      as: 'f',
                      in: {
                        message: '$$f.message',
                        timestamp: '$$f.timestamp'
                      }
                    }
                  }
                }
              ]
            },
            usageEntry: {
              $cond: [
                {
                  $and: [
                    {
                      $eq: [
                        {
                          $type: '$feedbackDigest'
                        },
                        'object'
                      ]
                    },
                    {
                      $eq: [
                        {
                          $ifNull: [
                            '$feedbackDigest.version',
                            -1
                          ]
                        },
                        {
                          $ifNull: [
                            '$feedbackVersion',
                            0
                          ]
                        }
                      ]
                    }
                  ]
                },
                '$feedbackDigest.kpiUsageEntry',
                {
                  $last: {
                    $filter: {
                      input: {
                        $map: {
                          input: {
                            $ifNull: [
                              '$feedback',
                              []
                            ]
                          },
                          as: 'f',
                          in: {
                            message: '$$f.message',
                            timestamp: '$$f.timestamp',
                            kind: '$$f.kind'
                          }
                        }
                      },
                      as: 'entry',
                      cond: {
                        $eq: [
                          '$$entry.kind',
                          'usage'
                        ]
                      }
                    }
                  }
                }
              ]
            },
            evidenceCount: {
              $cond: [
                {
                  $and: [
                    {
                      $eq: [
                        {
                          $type: '$feedbackDigest'
                        },
                        'object'
                      ]
                    },
                    {
                      $eq: [
                        {
                          $ifNull: [
                            '$feedbackDigest.version',
                            -1
                          ]
                        },
                        {
                          $ifNull: [
                            '$feedbackVersion',
                            0
                          ]
                        }
                      ]
                    }
                  ]
                },
                '$feedbackDigest.kpiEvidenceCount',
                {
                  $size: {
                    $filter: {
                      input: {
                        $map: {
                          input: {
                            $ifNull: [
                              '$feedback',
                              []
                            ]
                          },
                          as: 'f',
                          in: {
                            message: '$$f.message',
                            timestamp: '$$f.timestamp',
                            kind: '$$f.kind'
                          }
                        }
                      },
                      as: 'entry',
                      cond: {
                        $eq: [
                          '$$entry.kind',
                          'evidence'
                        ]
                      }
                    }
                  }
                }
              ]
            },
            ticketMarkerEntries: {
              $cond: [
                {
                  $and: [
                    {
                      $eq: [
                        {
                          $type: '$feedbackDigest'
                        },
                        'object'
                      ]
                    },
                    {
                      $eq: [
                        {
                          $ifNull: [
                            '$feedbackDigest.version',
                            -1
                          ]
                        },
                        {
                          $ifNull: [
                            '$feedbackVersion',
                            0
                          ]
                        }
                      ]
                    }
                  ]
                },
                '$feedbackDigest.kpiTicketMarkerEntries',
                {
                  $map: {
                    input: {
                      $filter: {
                        input: {
                          $ifNull: [
                            '$feedback',
                            []
                          ]
                        },
                        as: 'entry',
                        cond: {
                          $and: [
                            {
                              $not: [
                                {
                                  $in: [
                                    {
                                      $ifNull: [
                                        '$$entry.kind',
                                        null
                                      ]
                                    },
                                    [
                                      'agent-text'
                                    ]
                                  ]
                                }
                              ]
                            },
                            {
                              $regexMatch: {
                                input: {
                                  $ifNull: [
                                    '$$entry.message',
                                    ''
                                  ]
                                },
                                regex: '^\\s*\\[ticket\\]\\s*(#\\d+|[A-Z][A-Z0-9]*-\\d+)\\s+(started|done|blocked|refused|dissolved|trimmed)\\b\\s*(?:[—-]\\s*(.*))?$',
                                options: 'i'
                              }
                            }
                          ]
                        }
                      }
                    },
                    as: 'f',
                    in: {
                      message: '$$f.message',
                      timestamp: '$$f.timestamp'
                    }
                  }
                }
              ]
            }
          }
        }
      ]
    ]
  },
  {
    collection: 'dispatchTokens',
    method: 'countDocuments',
    args: [
      {
        $or: [
          {
            expiresAt: null
          },
          {
            expiresAt: {
              $exists: false
            }
          },
          {
            expiresAt: {
              $gt: '2026-06-10T12:00:00.000Z'
            }
          }
        ]
      }
    ]
  },
  {
    collection: 'proxyTokens',
    method: 'countDocuments',
    args: [
      {}
    ]
  },
  {
    collection: 'proxyEvents',
    method: 'aggregate',
    args: [
      [
        {
          $match: {
            timestamp: {
              $gte: '2026-05-11T12:00:00.000Z'
            }
          }
        },
        {
          $group: {
            _id: {
              method: '$method',
              endpoint: '$endpoint',
              status: '$status',
              hour: {
                $dateToString: {
                  format: '%Y-%m-%dT%H',
                  date: '$timestamp',
                  timezone: 'UTC'
                }
              }
            },
            count: {
              $sum: 1
            },
            urlKeys: {
              $addToSet: '$urlKey'
            }
          }
        }
      ]
    ]
  },
  {
    collection: 'agentStatus',
    method: 'find',
    args: [
      {
        timestamp: {
          $gte: '2026-05-11T12:00:00.000Z'
        }
      },
      {
        projection: {
          dispatchId: 1,
          status: 1,
          timestamp: 1,
          urlKey: 1
        }
      }
    ]
  },
  {
    collection: 'freeTier',
    method: 'find',
    args: [
      {}
    ]
  },
  {
    collection: 'reportHistory',
    method: 'find',
    args: [
      {}
    ]
  },
  {
    collection: 'kpiDailyRollup',
    method: 'aggregate',
    args: [
      [
        {
          $group: {
            _id: '$day',
            done: {
              $sum: '$done'
            }
          }
        }
      ]
    ]
  },
  {
    collection: 'kpiDailyRollup',
    method: 'findOne',
    args: [
      {
        _id: 'last-complete-day'
      }
    ]
  }
];

const FIND_SNAPSHOT = [
  {
    collection: 'sessions',
    method: 'find',
    args: [
      {},
      {
        projection: {
          expires: 1
        }
      }
    ]
  },
  {
    collection: 'userPreferences',
    method: 'countDocuments',
    args: [
      {}
    ]
  },
  {
    collection: 'workspacePreferences',
    method: 'find',
    args: [
      {}
    ]
  },
  {
    collection: 'customPrompts',
    method: 'find',
    args: [
      {}
    ]
  },
  {
    collection: 'localIssues',
    method: 'countDocuments',
    args: [
      {
        kind: 'issue'
      }
    ]
  },
  {
    collection: 'localIssues',
    method: 'countDocuments',
    args: [
      {
        kind: 'project'
      }
    ]
  },
  {
    collection: 'dispatchQueue',
    method: 'find',
    args: [
      {}
    ]
  },
  {
    collection: 'dispatchHistory',
    method: 'find',
    args: [
      {
        dispatchedAt: {
          $gte: '2026-05-11T12:00:00.000Z'
        }
      }
    ]
  },
  {
    collection: 'dispatchTokens',
    method: 'countDocuments',
    args: [
      {
        $or: [
          {
            expiresAt: null
          },
          {
            expiresAt: {
              $exists: false
            }
          },
          {
            expiresAt: {
              $gt: '2026-06-10T12:00:00.000Z'
            }
          }
        ]
      }
    ]
  },
  {
    collection: 'proxyTokens',
    method: 'countDocuments',
    args: [
      {}
    ]
  },
  {
    collection: 'proxyEvents',
    method: 'find',
    args: [
      {
        timestamp: {
          $gte: '2026-05-11T12:00:00.000Z'
        }
      },
      {
        projection: {
          method: 1,
          endpoint: 1,
          status: 1,
          timestamp: 1,
          urlKey: 1
        }
      }
    ]
  },
  {
    collection: 'agentStatus',
    method: 'find',
    args: [
      {
        timestamp: {
          $gte: '2026-05-11T12:00:00.000Z'
        }
      },
      {
        projection: {
          dispatchId: 1,
          status: 1,
          timestamp: 1,
          urlKey: 1
        }
      }
    ]
  },
  {
    collection: 'freeTier',
    method: 'find',
    args: [
      {}
    ]
  },
  {
    collection: 'reportHistory',
    method: 'find',
    args: [
      {}
    ]
  },
  {
    collection: 'kpiDailyRollup',
    method: 'find',
    args: [
      {},
      {
        projection: {
          _id: 0,
          day: 1,
          done: 1
        }
      }
    ]
  },
  {
    collection: 'kpiDailyRollup',
    method: 'findOne',
    args: [
      {
        _id: 'last-complete-day'
      }
    ]
  }
];
