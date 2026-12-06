'use client';

import { useMemo, useState } from 'react';
import { gql, useMutation, useQuery } from '@apollo/client';
import Link from 'next/link';
import { useSession } from 'next-auth/react';
import { Eye, Pencil } from 'lucide-react';
import RoleGate from '@/components/auth/RoleGate';
import { hasRole } from '@/lib/roles';

// 200 is the API's per-page cap; "Load more" pages beyond it, so every course stays reachable.
const PAGE_SIZE=200;
const GET=gql`query TheoryStudio($page:Int,$limit:Int,$allTeachers:Boolean){myCourses(page:$page,limit:$limit,allTeachers:$allTeachers){nodes{id slug title status language teacher{id user{displayName}}}pageInfo{hasNextPage totalCount}}}`;
const PROVISION=gql`mutation Provision {applyAsTeacher{id}}`;
const CREATE_COURSE=gql`mutation NewCourse($input:CreateCourseInput!){createCourse(input:$input){id title status}}`;
const PUBLISH_COURSE=gql`mutation PublishCourse($id:ID!){publishCourse(id:$id){id status}}`;

const STATUS_STYLES:Record<string,string>={PUBLISHED:'bg-green-50 text-green-700',DRAFT:'bg-amber-50 text-amber-700',ARCHIVED:'bg-gray-100 text-gray-500'};

export default function TheoryStudio(){
 const {data:session}=useSession();
 const isAdmin=hasRole((session as any)?.roles,'ADMIN');
 const [allTeachers,setAllTeachers]=useState(false);
 const {data,refetch,error,fetchMore,loading}=useQuery(GET,{variables:{page:1,limit:PAGE_SIZE,allTeachers},errorPolicy:'all',notifyOnNetworkStatusChange:true});
 const [provision]=useMutation(PROVISION); const [createCourse,{loading:courseSaving}]=useMutation(CREATE_COURSE);
 const [publishCourse]=useMutation(PUBLISH_COURSE);
 const [course,setCourse]=useState({title:'',description:'',level:'BEGINNER',instrument:'Piano',price:'0'});
 const [query,setQuery]=useState('');const [statusFilter,setStatusFilter]=useState('ALL');
 async function addCourse(e:React.FormEvent){e.preventDefault();await provision();await createCourse({variables:{input:{title:course.title,description:course.description,level:course.level,instruments:[course.instrument],musicStyles:[],price:Number(course.price),currency:'CHF',isFreeTier:Number(course.price)===0,language:'en'}}});setCourse({...course,title:'',description:''});await refetch();}
 const nodes:any[]=data?.myCourses?.nodes??[];
 const totalCount:number=data?.myCourses?.pageInfo?.totalCount??nodes.length;
 const hasNextPage=Boolean(data?.myCourses?.pageInfo?.hasNextPage);
 async function loadMore(){
  const nextPage=Math.floor(nodes.length/PAGE_SIZE)+1;
  await fetchMore({variables:{page:nextPage},updateQuery:(prev:any,{fetchMoreResult}:any)=>fetchMoreResult?{myCourses:{...fetchMoreResult.myCourses,nodes:[...prev.myCourses.nodes,...fetchMoreResult.myCourses.nodes]}}:prev});
 }
 const counts=useMemo(()=>{const acc:Record<string,number>={};for(const c of nodes)acc[c.status]=(acc[c.status]??0)+1;return acc;},[nodes]);
 const visible=useMemo(()=>{const q=query.trim().toLowerCase();return nodes.filter((c:any)=>(statusFilter==='ALL'||c.status===statusFilter)&&(!q||c.title.toLowerCase().includes(q)||(c.teacher?.user?.displayName??'').toLowerCase().includes(q)));},[nodes,query,statusFilter]);
 return <RoleGate allow={['TEACHER','ADMIN']} callbackUrl="/dashboard/teacher/content"><main className="mx-auto box-content max-w-6xl px-6 py-10">
  <Link href="/dashboard/teacher" className="text-sm text-primary-700">← Teacher workspace</Link>
  <p className="mt-4 inline-block rounded-full bg-blue-50 px-3 py-1 text-xs font-semibold text-blue-700">Learning pillar</p>
  <h1 className="mt-3 font-serif text-3xl font-bold">Theory studio</h1><p className="mt-2 text-gray-600">Author and publish native courses — theory, technique, and practice curricula.</p>
  {error&&<p className="mt-4 text-sm text-amber-700">Some studio data is still initializing: {error.message}</p>}
  <section className="card mt-8 p-6"><h2 className="text-xl font-semibold">New course</h2><form onSubmit={addCourse} className="mt-4 space-y-3">
   <input required className="input w-full" placeholder="Course title" value={course.title} onChange={e=>setCourse({...course,title:e.target.value})}/><textarea className="input w-full" placeholder="Description" value={course.description} onChange={e=>setCourse({...course,description:e.target.value})}/>
   <div className="grid grid-cols-2 gap-3"><select className="input" value={course.level} onChange={e=>setCourse({...course,level:e.target.value})}><option>BEGINNER</option><option>ELEMENTARY</option><option>INTERMEDIATE</option><option>ADVANCED</option><option>PROFESSIONAL</option></select><input className="input" value={course.instrument} onChange={e=>setCourse({...course,instrument:e.target.value})}/></div>
   <input type="number" min="0" step="0.01" className="input w-full" value={course.price} onChange={e=>setCourse({...course,price:e.target.value})}/><button className="btn-primary rounded-lg px-4 py-2" disabled={courseSaving}>Create draft</button>
  </form></section>
  <section className="card mt-6 p-6">
   <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-xl font-semibold">{allTeachers?'All courses':'Your courses'} <span className="text-base font-normal text-gray-500">({totalCount})</span></h2>
    {isAdmin&&<label className="flex items-center gap-2 text-sm text-gray-600"><input type="checkbox" checked={allTeachers} onChange={e=>setAllTeachers(e.target.checked)}/> Show every teacher&rsquo;s courses</label>}</div>
   <div className="mt-4 flex flex-wrap gap-2"><input className="input min-w-[12rem] flex-1" placeholder={allTeachers?'Filter by title or teacher':'Filter by title'} value={query} onChange={e=>setQuery(e.target.value)}/>
    <select className="input" value={statusFilter} onChange={e=>setStatusFilter(e.target.value)}><option value="ALL">All statuses ({nodes.length})</option>{['PUBLISHED','DRAFT','ARCHIVED'].map(s=><option key={s} value={s}>{s.charAt(0)+s.slice(1).toLowerCase()} ({counts[s]??0})</option>)}</select></div>
   <ul className="mt-4 space-y-2">{visible.map((c:any)=><li key={c.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-sm">
    <span className="min-w-0 flex-1"><span className="font-medium">{c.title}</span> <span className={`ml-1 rounded-full px-2 py-0.5 text-xs ${STATUS_STYLES[c.status]??'bg-gray-100'}`}>{c.status.toLowerCase()}</span> <span className="text-xs uppercase text-gray-400">{c.language}</span>{allTeachers&&c.teacher?.user?.displayName&&<span className="ml-2 text-xs text-gray-500">· {c.teacher.user.displayName}</span>}</span>
    <span className="flex items-center gap-4"><Link className="inline-flex items-center gap-1 text-primary-700" href={`/courses/${c.slug}/learn?preview=1`} title="See the course as an enrolled student sees it"><Eye className="h-4 w-4"/>Student preview</Link><Link className="inline-flex items-center gap-1 text-primary-700" href={`/dashboard/teacher/courses/${c.id}`}><Pencil className="h-4 w-4"/>Edit</Link>{c.status==='DRAFT'&&<button className="text-primary-700" onClick={async()=>{await publishCourse({variables:{id:c.id}});await refetch();}}>Publish</button>}</span></li>)}
    {!loading&&nodes.length===0&&<li className="rounded-xl border border-dashed p-6 text-center text-sm text-gray-500">No courses yet — create your first draft above.</li>}
    {nodes.length>0&&visible.length===0&&<li className="rounded-xl border border-dashed p-6 text-center text-sm text-gray-500">No course matches this filter.</li>}
   </ul>
   {hasNextPage&&<button className="btn-secondary mt-4 rounded-lg px-4 py-2 text-sm" disabled={loading} onClick={()=>void loadMore()}>{loading?'Loading…':`Load more (${nodes.length} of ${totalCount} shown)`}</button>}
  </section>
  <div className="mt-6"><Link href="/dashboard/teacher/content/performance" className="text-sm text-primary-700">Go to Performance studio →</Link></div>
 </main></RoleGate>;
}
