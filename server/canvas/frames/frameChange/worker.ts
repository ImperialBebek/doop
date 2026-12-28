import { jobs, type JobInput, type JobName } from './jobs.ts'

export default function run<Name extends JobName>({ job, input }: { job: Name; input: JobInput<Name> }) {
  return (jobs[job] as (input: JobInput<Name>) => unknown)(input)
}
