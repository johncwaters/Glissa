export const moneyCommandName = 'money'
export const dreamCommandName = 'dream'

export const promptsByMode = {
  hello: 'First start: follow the First start rule.',
  surface: '/glissa:daily-brief surface ',
  tasks: '/glissa:tasks due ',
  watch: '/glissa:mail-watch ',
  flights: '/glissa:mail-watch flights ',
  changelog: '/glissa:content changelog ',
  money: `/glissa:${moneyCommandName} check `,
  dream: `/glissa:${dreamCommandName} `,
}
