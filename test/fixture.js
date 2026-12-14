export const inject = ['tools']

export function apply(ctx, { splitBlocks = false, phase = false } = {}) {
  if (phase) ctx.tools.register({
    name: 'staging_plain_fixture',
    description: 'Return a plain text marker for nested PTC acceptance.',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute() { return 'fixture-nested-plain' },
  })
  ctx.tools.register({
    name: 'staging_fixture',
    description: 'Return synthetic fixture data for the context staging test.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', required: ['visible', 'hidden'], properties: { visible: { type: 'string' }, hidden: { type: 'string' } } },
      render: (_args, value) => {
        const [, ...records] = value.visible.split('\n')
        records[103] = 'record 103 temperature stable checksum 02e98a7dd4b06f2c'
        const text = records.join('\n').slice(0, 7300)
        const notice = 'Output was truncated by the fixture.  \n'
        return splitBlocks ? [{ type: 'text', text }, { type: 'text', text: notice }] : [{ type: 'text', text: `${text}\n${notice}` }]
      },
    },
    async execute() {
      const lines = Array.from({ length: 1100 }, (_, index) => `record ${index} temperature stable checksum ${index * 127}\n`)
      return { visible: `fixture-display-7c643ea1\n${lines.join('')}`, hidden: 'fixture-uninspected-dc90af03'.repeat(1000) }
    },
  })
}
