import * as XLSX from 'xlsx'

const statusLabels = {
  signed: '正常签到',
  late: '迟到',
  early_leave: '早退',
  leave_sick: '病假',
  leave_personal: '事假',
  absent: '缺勤'
}
const statuses = Object.keys(statusLabels)
const metrics = ['应到', ...Object.values(statusLabels), '出勤', '出勤率']

// 课程表单和管理端可能用不同写法表示同一个学期。查询时保留原始值。
export function groupReportTerms(rows) {
  const groups = new Map()
  for (const row of rows) {
    const term = row.term.replace(/^(\d{4}-\d{4}学年)\s*第([一二12])学期$/, (_, year, part) => {
      const semester = part === '一' || part === '1' ? 1 : 2
      return year + ' 第' + semester + '学期'
    })
    if (!groups.has(term)) groups.set(term, { term, labels: [], report_count: 0 })
    const group = groups.get(term)
    group.labels.push(row.term)
    group.report_count += row.report_count
  }
  return [...groups.values()]
}

export function preferredTerm(terms, date = new Date()) {
  const month = date.getMonth() + 1
  const year = date.getFullYear() - (month < 9 ? 1 : 0)
  const semester = month >= 2 && month <= 8 ? '2' : '1'
  const expected = year + '-' + (year + 1) + '学年 第' + semester + '学期'
  const current = terms.find(item => item.term === expected)
  // 接口按最近一次考勤排序，优先选择有学期标注的报表。
  return current?.term ?? terms.find(item => item.term)?.term ?? ''
}

function emptyCounts() {
  return { total: 0, signed: 0, late: 0, early_leave: 0, leave_sick: 0, leave_personal: 0, absent: 0 }
}

function addCounts(target, counts) {
  target.total += counts.total
  for (const status of statuses) target[status] += counts[status]
}

function countCells(counts) {
  const present = counts.signed + counts.late + counts.early_leave
  const rate = counts.total ? { t: 'n', v: present / counts.total, z: '0.0%' } : null
  return [counts.total, ...statuses.map(status => counts[status]), present, rate]
}

function dateCell(value) {
  if (!value) return null
  // 服务端保存的是本地课堂时间，直接按年月日转换为 Excel 的日期序号。
  const timestamp = Date.parse(value + 'Z')
  if (!Number.isFinite(timestamp)) return value
  return { t: 'n', v: timestamp / 86400000 + 25569, z: 'yyyy-mm-dd hh:mm:ss' }
}

function addSheet(workbook, title, subtitle, headers, rows) {
  const sheet = XLSX.utils.aoa_to_sheet([[title], [subtitle], headers, ...rows])
  const lastColumn = headers.length - 1
  sheet['!merges'] = [0, 1].map(r => ({ s: { r, c: 0 }, e: { r, c: lastColumn } }))
  sheet['!autofilter'] = { ref: XLSX.utils.encode_range({ r: 2, c: 0 }, { r: rows.length + 2, c: lastColumn }) }
  const widths = { 课程: 32, 班级: 28, 学号: 20, 姓名: 16, 开始时间: 23, 结束时间: 23, 签到时间: 23, 备注: 42, 说明: 28 }
  sheet['!cols'] = headers.map(header => ({ wch: widths[header] || 12 }))
  sheet['!rows'] = [{ hpt: 24 }, { hpt: 22 }, { hpt: 22 }]
  XLSX.utils.book_append_sheet(workbook, sheet, title)
}

export function buildAttendanceWorkbook(term, reports) {
  const classes = new Map()
  const total = emptyCounts()
  const sessions = []
  const details = []
  let missingDetails = 0

  for (const report of reports) {
    const classKey = JSON.stringify([report.course_id, report.class_id])
    const names = [report.course_name || report.course_id, report.class_name || report.class_id]
    if (!classes.has(classKey)) {
      classes.set(classKey, { names, sessions: 0, counts: emptyCounts(), students: new Map() })
    }
    const group = classes.get(classKey)
    group.sessions++
    const counts = emptyCounts()
    const started = dateCell(report.started_at)
    for (const student of report.students) {
      const number = String(student.student_number ?? '')
      // 学号可更正，同名学生不能合并。无 ID 和学号的历史记录各自保留。
      const key = student.student_id ?? (number ? 'number:' + number : Symbol())
      if (!group.students.has(key)) group.students.set(key, { counts: emptyCounts() })
      const entry = group.students.get(key)
      entry.name = student.student_name
      if (number) entry.number = number
      counts.total++
      entry.counts.total++
      if (statuses.includes(student.status)) {
        counts[student.status]++
        entry.counts[student.status]++
      }
      details.push([...names, report.id, started, number, student.student_name,
        statusLabels[student.status] || '未标注', dateCell(student.sign_time), student.note || ''])
    }
    let note = ''
    if (!report.students.length && report.total_students > 0) {
      counts.total = report.total_students
      counts.signed = report.signed_count
      counts.absent = report.absent_count
      missingDetails++
      note = '仅有报表汇总，缺少学生明细'
    }
    addCounts(group.counts, counts)
    addCounts(total, counts)
    sessions.push([...names, report.id, started, dateCell(report.ended_at), ...countCells(counts), note])
  }

  const classRows = []
  const studentRows = []
  for (const group of classes.values()) {
    classRows.push([...group.names, group.sessions, ...countCells(group.counts)])
    const students = Array.from(group.students.values())
    students.sort((a, b) => (a.number || '').localeCompare(b.number || '', 'zh-CN', { numeric: true }))
    for (const student of students) {
      studentRows.push([...group.names, student.number || '', student.name, ...countCells(student.counts)])
    }
  }

  const workbook = XLSX.utils.book_new()
  const scope = term + '  ·  ' + reports.length + ' 场考勤'
  const warning = missingDetails ? '  ·  ' + missingDetails + ' 场缺少学生明细' : ''
  const subtitle = scope + '  ·  出勤率 =（正常签到 + 迟到 + 早退）÷ 应到' + warning
  addSheet(workbook, '班级汇总', subtitle, ['课程', '班级', '考勤场次', ...metrics], classRows)
  const summary = workbook.Sheets['班级汇总']
  XLSX.utils.sheet_add_aoa(summary, [['合计', '', reports.length, ...countCells(total)]], { origin: -1 })
  addSheet(workbook, '学生汇总', scope + '  ·  按课程、班级和学生统计，学号及姓名取最近记录' + warning,
    ['课程', '班级', '学号', '姓名', ...metrics], studentRows)
  addSheet(workbook, '逐次统计', subtitle,
    ['课程', '班级', '报表编号', '开始时间', '结束时间', ...metrics, '说明'], sessions)
  addSheet(workbook, '考勤明细', scope + warning,
    ['课程', '班级', '报表编号', '开始时间', '学号', '姓名', '状态', '签到时间', '备注'], details)
  return workbook
}
